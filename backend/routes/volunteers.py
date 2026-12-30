def compute_volunteer_flags(cursor, vol_id, user_id, applicant_phone, vol, refs):

    """

    Computes automatic fraud & safety risk flags on submit.

    Stored in flags_json. Severity is 'info' or 'high'.

    """

    flags = []



    # 1. Duplicate phone against another volunteer applicant

    if applicant_phone:

        cursor.execute('''

            SELECT COUNT(*) AS cnt FROM volunteers v

            JOIN users u ON v.user_id = u.id

            WHERE u.phone = ? AND v.id != ?;

        ''', (applicant_phone, vol_id))

        cnt = cursor.fetchone()['cnt']

        if cnt > 0:

            flags.append({

                "code": "duplicate_phone",

                "severity": "high",

                "message": f"Applicant phone {applicant_phone} is also associated with another volunteer application."

            })



    # 2. Duplicate id_type plus id_last4 against another applicant

    id_type = vol.get('id_type')

    id_last4 = vol.get('id_last4')

    if id_type and id_last4:

        cursor.execute('''

            SELECT COUNT(*) AS cnt FROM volunteers

            WHERE id_type = ? AND id_last4 = ? AND id != ?;

        ''', (id_type, id_last4, vol_id))

        cnt = cursor.fetchone()['cnt']

        if cnt > 0:

            flags.append({

                "code": "duplicate_id",

                "severity": "high",

                "message": f"Duplicate ID: {id_type} ending with {id_last4} is already registered to another applicant."

            })



    # 3. Reference phone conflict:

    ref_phones = [r.get('phone', '').strip() for r in refs if r.get('phone')]

    if applicant_phone and any(p == applicant_phone for p in ref_phones):

        flags.append({

            "code": "reference_phone_conflict",

            "severity": "high",

            "message": "A reference phone number matches the applicant's own phone number."

        })



    if ref_phones:

        placeholders = ','.join('?' for _ in ref_phones)

        cursor.execute(f'''

            SELECT u.phone FROM users u

            JOIN volunteers v ON v.user_id = u.id

            WHERE v.id != ? AND u.phone IN ({placeholders});

        ''', [vol_id] + ref_phones)

        matched_other = cursor.fetchall()

        if matched_other:

            flags.append({

                "code": "reference_phone_conflict",

                "severity": "high",

                "message": "A reference phone number belongs to another volunteer applicant."

            })



    # 4. Rejection within the last 90 days:

    cursor.execute('''

        SELECT vr.ts, vr.action, v.reapply_after, v.updated_at

        FROM volunteers v

        LEFT JOIN volunteer_reviews vr ON vr.volunteer_id = v.id AND vr.action = 'reject'

        WHERE v.id = ?

          AND (

            (v.reapply_after IS NOT NULL AND v.updated_at >= datetime('now', '-90 days'))

            OR (vr.ts IS NOT NULL AND vr.ts >= datetime('now', '-90 days'))

          );

    ''', (vol_id,))

    if cursor.fetchone():

        flags.append({

            "code": "recent_rejection",

            "severity": "high",

            "message": "Applicant had a volunteer rejection within the last 90 days."

        })



    # 5. Name mismatch between typed signature and full name:

    typed_sig = (vol.get('typed_signature') or '').strip()

    full_name = (vol.get('full_name') or '').strip()

    if typed_sig != full_name:

        flags.append({

            "code": "name_signature_mismatch",

            "severity": "high",

            "message": f"Typed signature ('{typed_sig}') does not exactly match full name ('{full_name}')."

        })



    # 6. Incomplete profile:

    motivation = (vol.get('motivation') or '').strip()

    availability = (vol.get('availability_text') or '').strip()

    if not motivation or len(motivation) < 15 or not availability or len(availability) < 5:

        flags.append({

            "code": "incomplete_profile",

            "severity": "info",

            "message": "Profile has brief or incomplete motivation/availability information."

        })



    return flags



# backend/routes/volunteers.py – Community volunteer network, nearby active alerts, and response dispatch

import math

import json

import os

import uuid

import datetime

import secrets

from flask import Blueprint, request, jsonify, g
import jwt

from db import get_db
from logger import app_logger
from routes.auth import login_required, SECRET_KEY
from routes.alerts import is_valid_coord

try:
    from services.events import log_event
except ImportError:
    from backend.services.events import log_event

try:
    from services.volunteer_dispatch import (
        haversine_km,
        format_distance_band,
        get_search_radius_km,
        get_location_max_age_minutes,
        get_request_ttl_seconds,
        get_assignment_mode,
        expire_stale_requests,
        build_alert_volunteer_summary,
    )
except ImportError:
    from backend.services.volunteer_dispatch import (
        haversine_km,
        format_distance_band,
        get_search_radius_km,
        get_location_max_age_minutes,
        get_request_ttl_seconds,
        get_assignment_mode,
        expire_stale_requests,
        build_alert_volunteer_summary,
    )

try:
    from routes.push import get_vapid_config, dispatch_push_to_users
except ImportError:
    from backend.routes.push import get_vapid_config, dispatch_push_to_users

volunteers_bp = Blueprint('volunteers', __name__)


def _get_strict_jwt_user():
    """
    Strictly resolve the authenticated user from g.current_user or a valid Bearer JWT.
    Never borrows fallback user #10000 or random volunteer rows.
    """
    if hasattr(g, 'current_user') and g.current_user:
        return g.current_user
    auth_header = (request.headers.get('Authorization') or '').strip()
    token = ''
    if auth_header.startswith('Bearer '):
        token = auth_header.split(' ', 1)[1].strip()
    elif request.args.get('token'):
        token = str(request.args.get('token')).strip()
    if not token:
        return None
    try:
        payload = jwt.decode(token, SECRET_KEY, algorithms=['HS256'])
        uid = payload.get('user_id')
        if not uid:
            return None
        conn = get_db()
        c = conn.cursor()
        c.execute('SELECT id, name, phone, email FROM users WHERE id = ?;', (uid,))
        row = c.fetchone()
        conn.close()
        return dict(row) if row else None
    except Exception:
        return None


def _is_volunteer_valid(vol_row):
    """Return (is_approved_and_unexpired, status_code_label)."""
    if not vol_row:
        return False, 'not_registered'
    st = vol_row['status'] or 'draft'
    if st != 'approved':
        return False, st
    vu = vol_row['valid_until']
    if vu:
        try:
            vu_dt = datetime.datetime.strptime(str(vu)[:19], "%Y-%m-%d %H:%M:%S")
            if datetime.datetime.now() > vu_dt:
                return False, 'expired'
        except Exception:
            pass
    return True, 'approved'


def _is_location_fresh(vol_row):
    """Verify volunteer location exists and is newer than VOLUNTEER_LOCATION_MAX_AGE_MINUTES."""
    lat = vol_row['lat']
    lng = vol_row['lng']
    if lat is None or lng is None:
        return False, None
    ts_str = vol_row.get('location_updated_at') or vol_row.get('updated_at')
    if not ts_str:
        return False, None
    try:
        ts_dt = datetime.datetime.strptime(str(ts_str)[:19], "%Y-%m-%d %H:%M:%S")
        age_mins = max(0, int((datetime.datetime.utcnow() - ts_dt).total_seconds() // 60))
        return age_mins <= get_location_max_age_minutes(), age_mins
    except Exception:
        return True, 0





# ─── Route: POST /api/volunteers/status ──────────────────────
@volunteers_bp.route('/api/volunteers/status', methods=['POST'])
def update_volunteer_status():
    """
    Update volunteer availability and GPS position.
    Enforces separation between Registered, Verified (approved), and Available:
    unverified users cannot self-approve and remain unavailable for SOS matching until verified.
    """
    user = _get_strict_jwt_user()
    if not user:
        return jsonify({"ok": False, "error": "Authentication required to manage volunteer availability"}), 401

    data = request.get_json(silent=True) or {}
    user_id = user['id']
    requested_available = 1 if data.get('available') in (True, 1, 'true', '1') else 0
    lat = data.get('lat')
    lng = data.get('lng')
    note = (data.get('note') or '').strip()[:300]

    has_coords = (lat is not None and lng is not None)
    if has_coords:
        if not is_valid_coord(lat, lng):
            return jsonify({"ok": False, "error": "Invalid latitude or longitude coordinates"}), 400
        lat = float(lat)
        lng = float(lng)
    else:
        lat = None
        lng = None

    conn = get_db()
    cursor = conn.cursor()
    cursor.execute('SELECT id, status, valid_until FROM volunteers WHERE user_id = ?;', (user_id,))
    existing_vol = cursor.fetchone()

    if existing_vol:
        actual_status = existing_vol['status'] or 'draft'
        is_valid, _ = _is_volunteer_valid({'status': actual_status, 'valid_until': existing_vol['valid_until']})
        effective_available = requested_available if is_valid else 0

        if has_coords:
            cursor.execute('''
                UPDATE volunteers
                SET available = ?,
                    lat = ?,
                    lng = ?,
                    location_updated_at = CURRENT_TIMESTAMP,
                    note = COALESCE(?, note),
                    updated_at = CURRENT_TIMESTAMP
                WHERE user_id = ?;
            ''', (effective_available, lat, lng, note or None, user_id))
        else:
            cursor.execute('''
                UPDATE volunteers
                SET available = ?,
                    note = COALESCE(?, note),
                    updated_at = CURRENT_TIMESTAMP
                WHERE user_id = ?;
            ''', (effective_available, note or None, user_id))
    else:
        cursor.execute('''
            INSERT INTO volunteers (user_id, available, lat, lng, location_updated_at, status, note, updated_at)
            VALUES (?, 0, ?, ?, CASE WHEN ? IS NOT NULL THEN CURRENT_TIMESTAMP ELSE NULL END, 'pending', ?, CURRENT_TIMESTAMP);
        ''', (user_id, lat, lng, lat, note or None))

    conn.commit()
    cursor.execute('''
        SELECT id, user_id, available, lat, lng, status, note, valid_until, updated_at, location_updated_at
        FROM volunteers WHERE user_id = ?;
    ''', (user_id,))
    vol = dict(cursor.fetchone())
    conn.close()

    is_valid_after, effective_st = _is_volunteer_valid(vol)
    is_avail = is_valid_after and bool(vol['available'])
    msg = (
        "Verification by admin is required before going available to receive emergency SOS requests."
        if requested_available and not is_valid_after
        else ("Availability updated." if is_valid_after else "Volunteer profile saved (pending admin verification).")
    )

    return jsonify({
        "ok": True,
        "data": {
            "volunteer_id": vol['id'],
            "available": is_avail,
            "status": effective_st if vol['status'] == 'approved' and not is_valid_after else (vol['status'] or 'pending'),
            "eligible_for_alerts": is_avail and (vol['lat'] is not None and vol['lng'] is not None),
            "note": vol['note'] or '',
            "lat": vol['lat'],
            "lng": vol['lng'],
            "location_updated_at": vol['location_updated_at'],
            "updated_at": vol['updated_at'],
            "message": msg
        }
    }), 200


# ─── Route: GET /api/volunteers/profile ──────────────────────
@volunteers_bp.route('/api/volunteers/profile', methods=['GET'])
def get_volunteer_profile():
    """Return ONLY the authenticated user's own volunteer verification & availability status."""
    user = _get_strict_jwt_user()
    if not user:
        return jsonify({"ok": False, "error": "Authorization required"}), 401

    user_id = user['id']
    conn = get_db()
    cursor = conn.cursor()
    cursor.execute('''
        SELECT id, available, lat, lng, status, level, valid_until, note, updated_at, location_updated_at
        FROM volunteers WHERE user_id = ?;
    ''', (user_id,))
    vol = cursor.fetchone()

    priv_key, pub_key, _ = get_vapid_config()
    vapid_configured = bool(priv_key and pub_key)

    if not vol:
        conn.close()
        return jsonify({
            "ok": True,
            "data": {
                "registered": False,
                "status": "not_registered",
                "level": "provisional",
                "badge": "Provisional",
                "available": False,
                "location_fresh": False,
                "push_subscribed": False,
                "vapid_configured": vapid_configured,
                "search_radius_km": get_search_radius_km(),
                "completed_responses": 0,
                "valid_until": None,
                "note": ""
            }
        }), 200

    vol_d = dict(vol)
    vol_id = vol_d['id']
    cursor.execute('''
        SELECT COUNT(*) AS cnt
        FROM responses resp
        JOIN alerts a ON resp.alert_id = a.id
        WHERE resp.volunteer_id = ? AND resp.status = 'coming' AND a.status != 'active';
    ''', (vol_id,))
    comp_row = cursor.fetchone()
    completed_responses = comp_row['cnt'] if comp_row else 0

    cursor.execute('SELECT COUNT(*) AS cnt FROM push_subscriptions WHERE user_id = ?;', (user_id,))
    push_cnt = cursor.fetchone()['cnt']
    conn.close()

    is_valid, effective_status = _is_volunteer_valid(vol_d)
    loc_fresh, loc_age = _is_location_fresh(vol_d)
    lvl = vol_d['level'] or 'provisional'
    badge = 'Trusted' if lvl == 'trusted' else 'Provisional'

    return jsonify({
        "ok": True,
        "data": {
            "registered": True,
            "volunteer_id": vol_id,
            "status": effective_status if vol_d['status'] == 'approved' and not is_valid else (vol_d['status'] or 'draft'),
            "level": lvl,
            "badge": badge,
            "available": bool(vol_d['available']) and is_valid,
            "lat": vol_d['lat'],
            "lng": vol_d['lng'],
            "location_fresh": loc_fresh,
            "location_age_mins": loc_age,
            "push_subscribed": push_cnt > 0,
            "vapid_configured": vapid_configured,
            "search_radius_km": get_search_radius_km(),
            "note": vol_d['note'] or '',
            "completed_responses": completed_responses,
            "valid_until": vol_d['valid_until'],
            "location_updated_at": vol_d['location_updated_at'],
            "updated_at": vol_d['updated_at']
        }
    }), 200


def get_volunteer_alert_label(cursor, alert_id, volunteer_id):
    """
    Returns an anonymous label (e.g. 'Volunteer 1', 'Volunteer 2') for a volunteer
    on a specific alert. Real names are never used in incident logs.
    """
    cursor.execute('''
        SELECT volunteer_id FROM responses
        WHERE alert_id = ? AND status = 'coming'
        ORDER BY id ASC;
    ''', (alert_id,))
    rows = cursor.fetchall()
    v_ids = [r['volunteer_id'] for r in rows]
    if volunteer_id in v_ids:
        return f"Volunteer {v_ids.index(volunteer_id) + 1}"
    return f"Volunteer {len(v_ids) + 1}"


def log_incident_event(cursor, alert_id, event_type, actor_label, details):
    """Inserts a row into incident_events with anonymous actor labels."""
    try:
        cursor.execute('SELECT user_id FROM alerts WHERE id = ?;', (alert_id,))
        a_row = cursor.fetchone()
        owner_id = a_row['user_id'] if a_row else 1
        actor = 'volunteer' if ('volunteer' in str(actor_label).lower() or 'volunteer' in str(event_type).lower()) else 'system'
        log_event(
            user_id=owner_id,
            type=event_type,
            actor=actor,
            detail={'volunteer': actor_label, 'message': details},
            alert_id=alert_id,
            cursor=cursor
        )
    except Exception as e:
        app_logger.warning(f"[IncidentLog Error] {e}")


def check_and_record_volunteer_query(cursor, volunteer_id, max_per_hour=20):
    """Rate limiting for /api/volunteers/nearby-alerts (20 queries/hour)."""
    cursor.execute("DELETE FROM volunteer_query_log WHERE query_time < datetime('now', '-1 hour');")
    cursor.execute('''
        SELECT COUNT(*) AS cnt FROM volunteer_query_log
        WHERE volunteer_id = ? AND query_time >= datetime('now', '-1 hour');
    ''', (volunteer_id,))
    row = cursor.fetchone()
    count = row['cnt'] if row else 0
    if count >= max_per_hour:
        return False
    cursor.execute("INSERT INTO volunteer_query_log (volunteer_id) VALUES (?);", (volunteer_id,))
    return True


def _serialize_request_for_volunteer(req_row, alert_row, vol_level, dist_km):
    """Mask victim identity and exact GPS until request is accepted."""
    a_lat = alert_row['lat']
    a_lng = alert_row['lng']
    loc_avail = bool(alert_row['location_available']) if 'location_available' in alert_row.keys() else True
    is_silent = (alert_row['mode'] == 'silent')
    is_accepted = bool(req_row and req_row['request_status'] == 'accepted')

    rem_secs = 0
    if req_row and req_row['expires_at']:
        try:
            exp_dt = datetime.datetime.strptime(str(req_row['expires_at'])[:19], "%Y-%m-%d %H:%M:%S")
            rem_secs = max(0, int((exp_dt - datetime.datetime.utcnow()).total_seconds()))
        except Exception:
            rem_secs = get_request_ttl_seconds()

    dist_band = format_distance_band(dist_km)
    base_item = {
        "request_id": req_row['id'] if req_row else None,
        "id": alert_row['id'],
        "alert_id": alert_row['id'],
        "mode": alert_row['mode'],
        "status": alert_row['status'],
        "request_status": req_row['request_status'] if req_row else 'pending',
        "notification_channel": req_row['notification_channel'] if req_row else 'inbox_poll',
        "notification_status": req_row['notification_status'] if req_row else 'queued_inbox',
        "distance_km": round(dist_km, 2) if (is_accepted and dist_km is not None) else (round(dist_km, 1) if dist_km is not None else None),
        "distance_band": dist_band if loc_avail else "Location unavailable",
        "time": alert_row['started_at'],
        "requested_at": req_row['created_at'] if req_row else alert_row['started_at'],
        "expires_at": req_row['expires_at'] if req_row else None,
        "remaining_seconds": rem_secs,
        "safety_instruction": "Call 112 first. Do not confront anyone." if not is_silent else "High-risk silent alert. Call 112 first. Do not call or message her.",
        "responded": is_accepted,
    }

    if is_accepted and loc_avail and a_lat is not None and a_lng is not None:
        base_item.update({
            "lat": a_lat,
            "lng": a_lng,
            "maps_link": f"https://www.google.com/maps?q={a_lat},{a_lng}",
            "name": None if is_silent else (alert_row['name'].split()[0] if alert_row['name'] else "SafeHer User"),
            "verification_code": req_row['verification_code']
        })
    elif vol_level == 'trusted':
        base_item.update({
            "lat": None,
            "lng": None,
            "approximate_lat": None,
            "approximate_lng": None,
            "maps_link": None,
            "name": None
        })
    else:
        approx_lat = round(round(float(a_lat) / 0.003) * 0.003, 5) if (loc_avail and a_lat is not None) else None
        approx_lng = round(round(float(a_lng) / 0.003) * 0.003, 5) if (loc_avail and a_lng is not None) else None
        base_item.update({
            "lat": None,
            "lng": None,
            "approximate_lat": approx_lat,
            "approximate_lng": approx_lng,
            "maps_link": None,
            "name": None
        })
    return base_item


def _build_volunteer_inbox_response(user_id, vol_row, conn, req_lat=None, req_lng=None):
    """Shared logic for authenticated volunteer inbox (/api/volunteers/requests & /api/volunteers/nearby-alerts)."""
    cursor = conn.cursor()
    expire_stale_requests(cursor, conn)

    if not vol_row:
        return {
            "items": [],
            "approval_status": "not_registered",
            "available": False,
            "location_fresh": False,
            "message": "Volunteer verification registration required"
        }

    vol_d = dict(vol_row)
    vol_id = vol_d['id']
    vol_level = vol_d.get('level') or 'provisional'
    is_valid, effective_status = _is_volunteer_valid(vol_d)

    if not is_valid:
        return {
            "items": [],
            "approval_status": effective_status,
            "available": False,
            "location_fresh": False,
            "message": f"Volunteer matching disabled (status: {effective_status})."
        }

    if req_lat is not None and req_lng is not None and is_valid_coord(req_lat, req_lng):
        cursor.execute('''
            UPDATE volunteers
            SET lat = ?, lng = ?, location_updated_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
            WHERE id = ?;
        ''', (float(req_lat), float(req_lng), vol_id))
        conn.commit()
        vol_d['lat'] = float(req_lat)
        vol_d['lng'] = float(req_lng)
        vol_d['location_updated_at'] = datetime.datetime.utcnow().strftime("%Y-%m-%d %H:%M:%S")

    if not vol_d.get('available'):
        return {
            "items": [],
            "approval_status": "approved",
            "level": vol_level,
            "available": False,
            "location_fresh": _is_location_fresh(vol_d)[0],
            "message": "Availability is turned OFF."
        }

    loc_fresh, loc_age = _is_location_fresh(vol_d)
    if not loc_fresh:
        return {
            "items": [],
            "approval_status": "approved",
            "level": vol_level,
            "available": True,
            "location_fresh": False,
            "location_age_mins": loc_age,
            "message": "Volunteer GPS location is missing or stale. Refresh location to receive nearby requests."
        }

    v_lat = float(vol_d['lat'])
    v_lng = float(vol_d['lng'])
    radius_km = get_search_radius_km()

    cursor.execute('''
        SELECT vr.id AS vr_id, vr.alert_id, vr.volunteer_id, vr.distance_km, vr.distance_band,
               vr.approx_lat, vr.approx_lng, vr.request_status, vr.notification_channel,
               vr.notification_status, vr.verification_code, vr.expires_at, vr.created_at,
               a.id AS id, a.user_id AS victim_user_id, a.mode, a.status, a.lat, a.lng,
               COALESCE(a.location_available, 1) AS location_available, a.started_at,
               COALESCE(u.name, 'SafeHer User') AS name
        FROM volunteer_requests vr
        JOIN alerts a ON vr.alert_id = a.id
        LEFT JOIN users u ON a.user_id = u.id
        WHERE vr.volunteer_id = ?
          AND a.status = 'active'
          AND a.user_id != ?
          AND vr.request_status IN ('pending', 'viewed', 'accepted')
        ORDER BY CASE vr.request_status WHEN 'accepted' THEN 0 ELSE 1 END, vr.id DESC;
    ''', (vol_id, user_id))
    req_rows = [dict(r) for r in cursor.fetchall()]

    items = []
    seen_alert_ids = set()
    for r in req_rows:
        if r['mode'] == 'silent' and vol_level != 'trusted':
            continue
        seen_alert_ids.add(r['alert_id'])
        if r['request_status'] == 'pending':
            cursor.execute('''
                UPDATE volunteer_requests
                SET request_status = 'viewed', viewed_at = COALESCE(viewed_at, CURRENT_TIMESTAMP)
                WHERE id = ? AND request_status = 'pending';
            ''', (r['vr_id'],))
            r['request_status'] = 'viewed'

        if r['request_status'] == 'accepted':
            cursor.execute('''
                INSERT INTO volunteer_view_log (volunteer_id, alert_id)
                VALUES (?, ?);
            ''', (vol_id, r['alert_id']))

        dist_km = haversine_km(v_lat, v_lng, float(r['lat']), float(r['lng'])) if (r['location_available'] and r['lat'] is not None) else r.get('distance_km')
        r_for_ser = dict(r)
        r_for_ser['id'] = r['vr_id']
        items.append(_serialize_request_for_volunteer(r_for_ser, r, vol_level, dist_km))

    cursor.execute('''
        SELECT a.id, a.user_id, a.mode, a.status, a.lat, a.lng,
               COALESCE(a.location_available, 1) AS location_available, a.started_at,
               COALESCE(u.name, 'SafeHer User') AS name
        FROM alerts a
        LEFT JOIN users u ON a.user_id = u.id
        WHERE a.status = 'active'
          AND COALESCE(a.mode, 'normal') NOT IN ('share_location', 'ride_safety', 'uneasy')
          AND a.user_id != ?
        ORDER BY a.id DESC;
    ''', (user_id,))
    for alert_row in cursor.fetchall():
        aid = alert_row['id']
        if aid in seen_alert_ids:
            continue
        cursor.execute('SELECT id FROM volunteer_requests WHERE alert_id = ? AND volunteer_id = ?;', (aid, vol_id))
        if cursor.fetchone():
            continue
        if alert_row['mode'] == 'silent' and vol_level != 'trusted':
            continue
        loc_avail = bool(alert_row['location_available'])
        if not loc_avail or alert_row['lat'] is None or alert_row['lng'] is None:
            continue
        dist_km = haversine_km(v_lat, v_lng, float(alert_row['lat']), float(alert_row['lng']))
        if dist_km > radius_km:
            continue

        if get_assignment_mode() == 'single':
            cursor.execute("SELECT id FROM volunteer_requests WHERE alert_id = ? AND request_status = 'accepted';", (aid,))
            if cursor.fetchone():
                continue

        ttl_mod = f'+{int(get_request_ttl_seconds())} seconds'
        band = format_distance_band(dist_km)
        approx_lat = round(round(float(alert_row['lat']) / 0.003) * 0.003, 5) if vol_level != 'trusted' else None
        approx_lng = round(round(float(alert_row['lng']) / 0.003) * 0.003, 5) if vol_level != 'trusted' else None
        cursor.execute('''
            INSERT OR IGNORE INTO volunteer_requests (
                alert_id, volunteer_id, distance_km, distance_band, approx_lat, approx_lng,
                request_status, notification_channel, notification_status, expires_at, notified_at, viewed_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'viewed', 'inbox_poll', 'queued_inbox', datetime('now', ?), CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
        ''', (aid, vol_id, round(dist_km, 2), band, approx_lat, approx_lng, ttl_mod))
        req_id = cursor.lastrowid
        synthetic_req = {
            'id': req_id,
            'request_status': 'viewed',
            'notification_channel': 'inbox_poll',
            'notification_status': 'queued_inbox',
            'expires_at': (datetime.datetime.utcnow() + datetime.timedelta(seconds=get_request_ttl_seconds())).strftime('%Y-%m-%d %H:%M:%S'),
            'created_at': alert_row['started_at'],
            'verification_code': None
        }
        items.append(_serialize_request_for_volunteer(synthetic_req, dict(alert_row), vol_level, dist_km))

    conn.commit()
    return {
        "items": items,
        "approval_status": "approved",
        "level": vol_level,
        "available": True,
        "location_fresh": True,
        "location_age_mins": loc_age,
        "search_radius_km": radius_km
    }


# ─── Route: GET /api/volunteers/requests (Live Inbox Polling) ─
@volunteers_bp.route('/api/volunteers/requests', methods=['GET'])
def get_volunteer_requests_inbox():
    """
    Dedicated polling inbox for authenticated volunteers (10s poll friendly, generous 720/hr rate limit).
    """
    user = _get_strict_jwt_user()
    if not user:
        return jsonify({"ok": False, "error": "Authorization required"}), 401

    user_id = user['id']
    conn = get_db()
    cursor = conn.cursor()
    cursor.execute('''
        SELECT id, user_id, lat, lng, available, status, level, valid_until, updated_at, location_updated_at
        FROM volunteers WHERE user_id = ?;
    ''', (user_id,))
    vol = cursor.fetchone()

    req_lat = request.args.get('lat', type=float)
    req_lng = request.args.get('lng', type=float)
    res_data = _build_volunteer_inbox_response(user_id, vol, conn, req_lat=req_lat, req_lng=req_lng)

    cursor.execute('SELECT COUNT(*) AS cnt FROM push_subscriptions WHERE user_id = ?;', (user_id,))
    push_cnt = cursor.fetchone()['cnt']
    conn.close()

    priv_key, pub_key, _ = get_vapid_config()
    return jsonify({
        "ok": True,
        "data": res_data["items"],
        "approval_status": res_data["approval_status"],
        "level": res_data.get("level"),
        "available": res_data.get("available", False),
        "location_fresh": res_data.get("location_fresh", False),
        "location_age_mins": res_data.get("location_age_mins"),
        "search_radius_km": res_data.get("search_radius_km", get_search_radius_km()),
        "push_subscribed": push_cnt > 0,
        "vapid_configured": bool(priv_key and pub_key),
        "message": res_data.get("message")
    }), 200


# ─── Route: GET /api/volunteers/nearby-alerts ────────────────
@volunteers_bp.route('/api/volunteers/nearby-alerts', methods=['GET'])
def get_nearby_alerts():
    """
    Strictly verified & available volunteer query endpoint (rate-limited to 20 queries/hour).
    Never borrows another volunteer's record and never auto-approves unverified applicants.
    """
    user = _get_strict_jwt_user()
    if not user:
        return jsonify({"ok": False, "error": "Authorization required"}), 401

    user_id = user['id']
    conn = get_db()
    cursor = conn.cursor()
    cursor.execute('''
        SELECT id, user_id, lat, lng, available, status, level, valid_until, updated_at, location_updated_at
        FROM volunteers WHERE user_id = ?;
    ''', (user_id,))
    vol = cursor.fetchone()

    if not vol:
        conn.close()
        return jsonify({
            "ok": True,
            "data": [],
            "approval_status": "not_registered",
            "message": "Volunteer registration required"
        }), 200

    vol_d = dict(vol)
    is_valid, effective_status = _is_volunteer_valid(vol_d)
    if not is_valid:
        conn.close()
        return jsonify({
            "ok": True,
            "data": [],
            "approval_status": effective_status,
            "message": f"Volunteer matching is disabled (status: {effective_status})."
        }), 200

    if not check_and_record_volunteer_query(cursor, vol_d['id'], max_per_hour=20):
        conn.commit()
        conn.close()
        return jsonify({
            "ok": False,
            "error": "Rate limit exceeded: At most 20 nearby-alert queries per hour are permitted."
        }), 429

    req_lat = request.args.get('lat', type=float)
    req_lng = request.args.get('lng', type=float)
    res_data = _build_volunteer_inbox_response(user_id, vol, conn, req_lat=req_lat, req_lng=req_lng)
    conn.close()

    return jsonify({
        "ok": True,
        "data": res_data["items"],
        "approval_status": res_data["approval_status"],
        "level": res_data.get("level"),
        "available": res_data.get("available", False),
        "location_fresh": res_data.get("location_fresh", False),
        "message": res_data.get("message")
    }), 200


# ─── Transactional Accept / Decline / Cancel Handler ─────────
def _execute_volunteer_response(user, alert_id, raw_status):
    """Atomically accept, decline, or cancel a volunteer response with SQLite BEGIN IMMEDIATE locking."""
    norm = (raw_status or '').strip().lower()
    if norm in ('accept', 'accepted', 'coming'):
        action = 'accept'
    elif norm in ('decline', 'declined', 'cannot', 'cancel', 'cancelled'):
        action = 'decline'
    else:
        return False, "Status must be 'coming'/'accept' or 'cannot'/'decline'", 400

    user_id = user['id']
    conn = get_db()
    conn.isolation_level = None
    cursor = conn.cursor()

    try:
        cursor.execute('BEGIN IMMEDIATE;')
        expire_stale_requests(cursor)

        cursor.execute('''
            SELECT id, status, level, full_name, valid_until, available, lat, lng
            FROM volunteers WHERE user_id = ?;
        ''', (user_id,))
        vol_row = cursor.fetchone()
        if not vol_row:
            cursor.execute('ROLLBACK;')
            conn.close()
            return False, "Volunteer profile not found or not verified", 403

        vol = dict(vol_row)
        volunteer_id = vol['id']
        is_valid, eff_status = _is_volunteer_valid(vol)
        if not is_valid:
            cursor.execute('ROLLBACK;')
            conn.close()
            return False, f"Only active approved volunteers can respond (current status: {eff_status})", 403

        cursor.execute('''
            SELECT id, status, user_id, mode, lat, lng, COALESCE(location_available, 1) AS location_available, share_token
            FROM alerts WHERE id = ?;
        ''', (alert_id,))
        alert_row = cursor.fetchone()
        if not alert_row:
            cursor.execute('ROLLBACK;')
            conn.close()
            return False, "Alert not found", 404
        alert = dict(alert_row)

        if alert['user_id'] == user_id:
            cursor.execute('ROLLBACK;')
            conn.close()
            return False, "You cannot respond as a volunteer to your own SOS alert", 403

        if action == 'accept' and alert['status'] != 'active':
            cursor.execute('ROLLBACK;')
            conn.close()
            return False, f"This SOS alert is no longer active (status: {alert['status']})", 409

        cursor.execute('SELECT * FROM volunteer_requests WHERE alert_id = ? AND volunteer_id = ?;', (alert_id, volunteer_id))
        vr_row = cursor.fetchone()
        if vr_row and vr_row['request_status'] == 'expired':
            cursor.execute('ROLLBACK;')
            conn.close()
            return False, "This assistance request has expired", 410

        cursor.execute('SELECT id, status, verification_code FROM responses WHERE alert_id = ? AND volunteer_id = ?;', (alert_id, volunteer_id))
        existing_resp = cursor.fetchone()

        if action == 'decline':
            was_accepted = (
                (vr_row and vr_row['request_status'] == 'accepted')
                or (existing_resp and existing_resp['status'] == 'coming')
            )
            new_vr_state = 'cancelled_assistance' if was_accepted else 'declined'
            if vr_row:
                cursor.execute('''
                    UPDATE volunteer_requests
                    SET request_status = ?, verification_code = NULL, responded_at = CURRENT_TIMESTAMP
                    WHERE id = ?;
                ''', (new_vr_state, vr_row['id']))
            else:
                cursor.execute('''
                    INSERT INTO volunteer_requests (
                        alert_id, volunteer_id, request_status, expires_at, responded_at
                    ) VALUES (?, ?, ?, datetime('now', '+300 seconds'), CURRENT_TIMESTAMP);
                ''', (alert_id, volunteer_id, new_vr_state))

            if existing_resp:
                cursor.execute("UPDATE responses SET status = 'cannot', verification_code = NULL WHERE id = ?;", (existing_resp['id'],))
            else:
                cursor.execute("INSERT INTO responses (alert_id, volunteer_id, status, time) VALUES (?, ?, 'cannot', CURRENT_TIMESTAMP);", (alert_id, volunteer_id))

            if was_accepted and get_assignment_mode() == 'single' and alert['status'] == 'active':
                cursor.execute('''
                    UPDATE volunteer_requests
                    SET request_status = 'pending'
                    WHERE alert_id = ? AND request_status = 'closed_claimed' AND datetime(expires_at) > datetime('now');
                ''', (alert_id,))
                cursor.execute("UPDATE alerts SET volunteer_search_status = 'requests_created' WHERE id = ?;", (alert_id,))

            actor_label = get_volunteer_alert_label(cursor, alert_id, volunteer_id)
            log_event(
                user_id=alert['user_id'],
                type='volunteer_responded',
                actor='volunteer',
                detail={'volunteer': actor_label, 'status': 'cannot', 'request_status': new_vr_state},
                alert_id=alert_id,
                cursor=cursor
            )
            log_incident_event(cursor, alert_id, 'volunteer_cannot', actor_label,
                               f"{actor_label} cannot continue" if was_accepted else f"{actor_label} declined request")
            cursor.execute('COMMIT;')
            conn.close()
            return True, {
                "alert_id": alert_id,
                "request_id": vr_row['id'] if vr_row else None,
                "volunteer_id": volunteer_id,
                "status": "cannot",
                "request_status": new_vr_state,
                "message": "Response updated: You cannot continue" if was_accepted else "Request declined"
            }, 200

        if existing_resp and existing_resp['status'] == 'coming':
            cursor.execute('ROLLBACK;')
            conn.close()
            return False, "You have already accepted this SOS request", 409

        if get_assignment_mode() == 'single':
            cursor.execute('''
                SELECT volunteer_id FROM volunteer_requests
                WHERE alert_id = ? AND request_status = 'accepted' AND volunteer_id != ?;
            ''', (alert_id, volunteer_id))
            claimed_vr = cursor.fetchone()
            cursor.execute('''
                SELECT volunteer_id FROM responses
                WHERE alert_id = ? AND status = 'coming' AND volunteer_id != ?;
            ''', (alert_id, volunteer_id))
            claimed_resp = cursor.fetchone()
            if claimed_vr or claimed_resp:
                cursor.execute('ROLLBACK;')
                conn.close()
                return False, "Another verified volunteer has already accepted this SOS request.", 409

        verification_code = f"{secrets.randbelow(9000) + 1000}"

        if existing_resp:
            cursor.execute('''
                UPDATE responses SET status = 'coming', verification_code = ?, time = CURRENT_TIMESTAMP
                WHERE id = ?;
            ''', (verification_code, existing_resp['id']))
        else:
            cursor.execute('''
                INSERT INTO responses (alert_id, volunteer_id, status, verification_code, time)
                VALUES (?, ?, 'coming', ?, CURRENT_TIMESTAMP);
            ''', (alert_id, volunteer_id, verification_code))

        if vr_row:
            cursor.execute('''
                UPDATE volunteer_requests
                SET request_status = 'accepted',
                    verification_code = ?,
                    responded_at = CURRENT_TIMESTAMP
                WHERE id = ?;
            ''', (verification_code, vr_row['id']))
            req_id = vr_row['id']
        else:
            cursor.execute('''
                INSERT INTO volunteer_requests (
                    alert_id, volunteer_id, request_status, notification_channel, notification_status,
                    verification_code, expires_at, notified_at, responded_at
                ) VALUES (?, ?, 'accepted', 'inbox_poll', 'queued_inbox', ?, datetime('now', '+300 seconds'), CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
            ''', (alert_id, volunteer_id, verification_code))
            req_id = cursor.lastrowid

        if get_assignment_mode() == 'single':
            cursor.execute('''
                UPDATE volunteer_requests
                SET request_status = 'closed_claimed'
                WHERE alert_id = ? AND volunteer_id != ? AND request_status IN ('pending', 'viewed');
            ''', (alert_id, volunteer_id))

        cursor.execute("UPDATE alerts SET volunteer_search_status = 'volunteer_accepted' WHERE id = ?;", (alert_id,))

        actor_label = get_volunteer_alert_label(cursor, alert_id, volunteer_id)
        cursor.execute('INSERT INTO volunteer_view_log (volunteer_id, alert_id) VALUES (?, ?);', (volunteer_id, alert_id))
        log_event(
            user_id=alert['user_id'],
            type='volunteer_responded',
            actor='volunteer',
            detail={'volunteer': actor_label, 'status': 'coming', 'request_status': 'accepted'},
            alert_id=alert_id,
            cursor=cursor
        )
        log_incident_event(cursor, alert_id, 'volunteer_coming', actor_label, f"{actor_label} accepted the assistance request")
        cursor.execute('COMMIT;')
    except Exception as ex:
        try:
            cursor.execute('ROLLBACK;')
        except Exception:
            pass
        conn.close()
        app_logger.error(f"[VOLUNTEER RESPOND TRANSACTION ERROR] {ex}")
        return False, "Failed to record volunteer response", 500

    conn.close()

    try:
        from routes.push import notify_victim_volunteer_coming
        notify_victim_volunteer_coming(alert['user_id'], alert_id, alert['mode'])
    except Exception:
        pass
    try:
        from services.notify import notify
        frontend_url = os.getenv('FRONTEND_URL', 'https://rohancse2025.github.io/Safeher').rstrip('/')
        notify(
            event_type='volunteer_coming',
            user_id=alert['user_id'],
            context={
                'volunteer_name': vol.get('full_name') or 'A verified community volunteer',
                'lat': alert['lat'],
                'lng': alert['lng'],
                'alert_id': alert_id,
                'track_url': f"{frontend_url}/track.html?t={alert.get('share_token', '')}"
            },
            alert_id=alert_id,
            event_key=f"alert:{alert_id}:volunteer_coming:{volunteer_id}"
        )
    except Exception as notif_err:
        app_logger.warning(f"[NOTIFY VOLUNTEER COMING ERROR] {notif_err}")

    loc_avail = bool(alert.get('location_available', 1))
    return True, {
        "alert_id": alert_id,
        "request_id": req_id,
        "volunteer_id": volunteer_id,
        "status": "coming",
        "request_status": "accepted",
        "verification_code": verification_code,
        "exact_location": {
            "lat": alert['lat'] if loc_avail else None,
            "lng": alert['lng'] if loc_avail else None,
            "location_available": loc_avail,
            "maps_link": f"https://www.google.com/maps?q={alert['lat']},{alert['lng']}" if (loc_avail and alert['lat'] and alert['lng']) else None
        },
        "message": "Assistance request accepted."
    }, 200


# ─── Route: POST /api/alerts/<id>/respond ─────────────────────
@volunteers_bp.route('/api/alerts/<int:alert_id>/respond', methods=['POST'])
def respond_to_alert(alert_id):
    """Volunteer responds to an SOS alert (coming/accept or cannot/decline)."""
    user = _get_strict_jwt_user()
    if not user:
        return jsonify({"ok": False, "error": "Authorization required"}), 401

    data = request.get_json(silent=True) or {}
    ok, payload_or_err, code = _execute_volunteer_response(user, alert_id, data.get('status'))
    if not ok:
        return jsonify({"ok": False, "error": payload_or_err}), code
    return jsonify({"ok": True, "data": payload_or_err}), 200


# ─── Route: POST /api/volunteer-requests/<req_id>/respond ───
@volunteers_bp.route('/api/volunteer-requests/<int:req_id>/respond', methods=['POST'])
def respond_to_volunteer_request(req_id):
    """Volunteer accepts or declines a specific volunteer_requests row by request ID."""
    user = _get_strict_jwt_user()
    if not user:
        return jsonify({"ok": False, "error": "Authorization required"}), 401

    conn = get_db()
    cursor = conn.cursor()
    cursor.execute('''
        SELECT vr.alert_id, vr.volunteer_id, v.user_id
        FROM volunteer_requests vr
        JOIN volunteers v ON vr.volunteer_id = v.id
        WHERE vr.id = ?;
    ''', (req_id,))
    row = cursor.fetchone()
    conn.close()
    if not row:
        return jsonify({"ok": False, "error": "Assistance request not found"}), 404
    if row['user_id'] != user['id']:
        return jsonify({"ok": False, "error": "Unauthorized for this volunteer request"}), 403

    data = request.get_json(silent=True) or {}
    ok, payload_or_err, code = _execute_volunteer_response(user, row['alert_id'], data.get('status'))
    if not ok:
        return jsonify({"ok": False, "error": payload_or_err}), code
    return jsonify({"ok": True, "data": payload_or_err}), 200


# ─── Route: POST /api/volunteer-requests/<req_id>/complete ──
@volunteers_bp.route('/api/volunteer-requests/<int:req_id>/complete', methods=['POST'])
def complete_volunteer_request(req_id):
    """Mark an accepted volunteer assistance request as completed."""
    user = _get_strict_jwt_user()
    if not user:
        return jsonify({"ok": False, "error": "Authorization required"}), 401

    conn = get_db()
    cursor = conn.cursor()
    cursor.execute('''
        SELECT vr.id, vr.alert_id, vr.volunteer_id, vr.request_status, v.user_id
        FROM volunteer_requests vr
        JOIN volunteers v ON vr.volunteer_id = v.id
        WHERE vr.id = ?;
    ''', (req_id,))
    row = cursor.fetchone()
    if not row:
        conn.close()
        return jsonify({"ok": False, "error": "Request not found"}), 404
    if row['user_id'] != user['id']:
        conn.close()
        return jsonify({"ok": False, "error": "Unauthorized"}), 403
    if row['request_status'] != 'accepted':
        conn.close()
        return jsonify({"ok": False, "error": f"Only accepted requests can be completed (current: {row['request_status']})"}), 409

    cursor.execute('''
        UPDATE volunteer_requests
        SET request_status = 'completed', completed_at = CURRENT_TIMESTAMP
        WHERE id = ?;
    ''', (req_id,))
    actor_label = get_volunteer_alert_label(cursor, row['alert_id'], row['volunteer_id'])
    log_incident_event(cursor, row['alert_id'], 'volunteer_completed', actor_label, f"{actor_label} marked assistance completed")
    conn.commit()
    conn.close()

    return jsonify({"ok": True, "data": {"request_id": req_id, "request_status": "completed"}}), 200


# ─── Route: GET /api/alerts/<id>/status ──────────────────────
@volunteers_bp.route('/api/alerts/<int:alert_id>/status', methods=['GET'])
def get_alert_volunteer_status(alert_id):
    """
    Get truthful alert status, volunteer request delivery/view/accept counts from volunteer_requests,
    contact responses, and accepted responders list.
    """
    conn = get_db()
    cursor = conn.cursor()
    cursor.execute('SELECT id, status, user_id FROM alerts WHERE id = ?;', (alert_id,))
    alert = cursor.fetchone()
    if not alert:
        conn.close()
        return jsonify({
            "ok": True,
            "data": {
                "alert_id": alert_id,
                "status": "resolved",
                "volunteers_coming": 0,
                "dispatched_to": 0,
                "volunteer_search_status": "cancelled",
                "status_message": "Alert not found or already resolved.",
                "requests_counts": {},
                "contact_responses": [],
                "responders": []
            }
        }), 200

    target_alert_id = alert['id']
    summary = build_alert_volunteer_summary(cursor, target_alert_id)

    cursor.execute('''
        SELECT r.id AS resp_id, r.verification_code, r.time AS responded_at,
               v.id AS volunteer_id, v.full_name, v.level, v.selfie_path,
               COALESCE(v.full_name, u.name, 'Volunteer') AS user_name
        FROM responses r
        JOIN volunteers v ON r.volunteer_id = v.id
        LEFT JOIN users u ON v.user_id = u.id
        WHERE r.alert_id = ? AND r.status = 'coming'
        ORDER BY r.id ASC;
    ''', (target_alert_id,))
    vol_rows = cursor.fetchall()

    responders = []
    for r in vol_rows:
        v_id = r['volunteer_id']
        full_n = (r['full_name'] or r['user_name'] or 'Volunteer').strip()
        first_n = full_n.split()[0] if full_n else "Volunteer"
        badge = "Trusted" if r['level'] == 'trusted' else "Provisional"

        cursor.execute('''
            SELECT COUNT(*) AS cnt
            FROM responses resp
            JOIN alerts a ON resp.alert_id = a.id
            WHERE resp.volunteer_id = ? AND resp.status = 'coming' AND a.status != 'active';
        ''', (v_id,))
        comp_row = cursor.fetchone()
        completed_count = comp_row['cnt'] if comp_row else 0
        selfie_url = f"/api/alerts/{target_alert_id}/responder-selfie/{v_id}" if r['selfie_path'] else None

        responders.append({
            "volunteer_id": v_id,
            "first_name": first_n,
            "badge": badge,
            "completed_responses": completed_count,
            "verification_code": r['verification_code'],
            "selfie_url": selfie_url,
            "time": r['responded_at']
        })

    cursor.execute('''
        SELECT COALESCE(c.name, 'Emergency Contact') AS name, cr.status, cr.created_at AS time
        FROM contact_responses cr
        LEFT JOIN contacts c ON cr.contact_id = c.id
        WHERE cr.alert_id = ?
        ORDER BY cr.id DESC;
    ''', (target_alert_id,))
    contact_responses = [
        {"name": r['name'] or 'Emergency Contact', "status": r['status'], "time": r['time']}
        for r in cursor.fetchall()
    ]
    conn.close()

    real_requests_created = summary.get('counts', {}).get('requests_created', 0)

    return jsonify({
        "ok": True,
        "data": {
            "alert_id": target_alert_id,
            "status": alert['status'],
            "volunteers_coming": len(responders),
            "dispatched_to": real_requests_created,
            "volunteer_search_status": summary.get('volunteer_search_status'),
            "status_message": summary.get('status_message'),
            "assignment_mode": summary.get('assignment_mode'),
            "search_radius_km": summary.get('search_radius_km'),
            "requests_counts": summary.get('counts', {}),
            "contact_responses": contact_responses,
            "responders": responders
        }
    }), 200


# ─── Route: GET /api/volunteers/count ────────────────────────
@volunteers_bp.route('/api/volunteers/count', methods=['GET'])
def get_available_volunteers_count():
    """
    Return ONLY genuinely approved, available, unexpired volunteers with fresh GPS coordinates
    within radius_km, excluding the requesting user.
    """
    lat_param = request.args.get('lat')
    lng_param = request.args.get('lng')
    radius_km = request.args.get('radius_km', default=get_search_radius_km(), type=float)
    max_age_mins = get_location_max_age_minutes()

    auth_user = _get_strict_jwt_user()
    user_id = auth_user['id'] if auth_user else None

    conn = get_db()
    cursor = conn.cursor()

    if lat_param is not None and lng_param is not None:
        try:
            u_lat = float(lat_param)
            u_lng = float(lng_param)
            if user_id:
                cursor.execute('''
                    SELECT id, user_id, lat, lng FROM volunteers
                    WHERE available = 1 AND status = 'approved'
                      AND (valid_until IS NULL OR datetime(valid_until) > datetime('now'))
                      AND user_id != ?
                      AND lat IS NOT NULL AND lng IS NOT NULL
                      AND COALESCE(location_updated_at, updated_at) >= datetime('now', ?);
                ''', (user_id, f'-{int(max_age_mins)} minutes'))
            else:
                cursor.execute('''
                    SELECT id, user_id, lat, lng FROM volunteers
                    WHERE available = 1 AND status = 'approved'
                      AND (valid_until IS NULL OR datetime(valid_until) > datetime('now'))
                      AND lat IS NOT NULL AND lng IS NOT NULL
                      AND COALESCE(location_updated_at, updated_at) >= datetime('now', ?);
                ''', (f'-{int(max_age_mins)} minutes',))
            rows = cursor.fetchall()
            count = sum(1 for r in rows if haversine_km(u_lat, u_lng, r['lat'], r['lng']) <= radius_km)
            conn.close()
            return jsonify({
                "ok": True,
                "data": {
                    "available_volunteers": count,
                    "nearby": True,
                    "radius_km": radius_km
                }
            }), 200
        except (ValueError, TypeError):
            pass

    if user_id:
        cursor.execute('''
            SELECT COUNT(*) AS total FROM volunteers
            WHERE available = 1 AND status = 'approved'
              AND (valid_until IS NULL OR datetime(valid_until) > datetime('now'))
              AND user_id != ?;
        ''', (user_id,))
    else:
        cursor.execute('''
            SELECT COUNT(*) AS total FROM volunteers
            WHERE available = 1 AND status = 'approved'
              AND (valid_until IS NULL OR datetime(valid_until) > datetime('now'));
        ''')
    count = cursor.fetchone()['total']
    conn.close()
    return jsonify({
        "ok": True,
        "data": {
            "available_volunteers": count,
            "nearby": False
        }
    }), 200


# ─── Volunteer Training & Questionnaire Bank ─────────────────

VOLUNTEER_TRAINING_QUESTIONS = [

    {

        "id": 1,

        "question": "What is the very first action you must take when responding to an emergency alert?",

        "options": [

            "Call 112 first and don’t confront anyone",

            "Confront any suspected person immediately to protect the victim",

            "Wait 30 minutes to see if the situation de-escalates on its own",

            "Take photographs of the scene to document what happened"

        ],

        "correct_answer": "Call 112 first and don’t confront anyone"

    },

    {

        "id": 2,

        "question": "When arriving near the alert location, you see the person is accompanied by someone acting threateningly. What should you do?",

        "options": [

            "If the person is with someone threatening, stay at a distance and call 112",

            "Physically intervene immediately between the person and the threat",

            "Shout at the person threatening her to intimidate them",

            "Follow them quietly into secluded areas without informing police"

        ],

        "correct_answer": "If the person is with someone threatening, stay at a distance and call 112"

    },

    {

        "id": 3,

        "question": "What are the strict rules regarding social media and privacy after responding to an emergency?",

        "options": [

            "Never post the person’s location, photo or story on social media",

            "You can post photos of the incident if you blur their face",

            "Posting their real-time location online is allowed to gather community help",

            "You may share the incident story as long as you do not name the street"

        ],

        "correct_answer": "Never post the person’s location, photo or story on social media"

    },

    {

        "id": 4,

        "question": "After an emergency incident has ended, what is the policy regarding contacting the person you assisted?",

        "options": [

            "Never contact the person afterwards without their clear consent",

            "You should call them the next day to ask how they are feeling",

            "You may add them on social messaging platforms using their emergency contact info",

            "It is permitted to visit their home if you want to ensure they reached safely"

        ],

        "correct_answer": "Never contact the person afterwards without their clear consent"

    },

    {

        "id": 5,

        "question": "If you receive an emergency alert but you are currently alone in an unsafe or deserted location, what should you do?",

        "options": [

            "If you are alone in an unsafe place, use “Can’t help” and don’t go",

            "Proceed to the alert location anyway because the victim needs help",

            "Call out loudly in your area to see if strangers will accompany you",

            "Turn off your phone and ignore the alert completely"

        ],

        "correct_answer": "If you are alone in an unsafe place, use “Can’t help” and don’t go"

    },

    {

        "id": 6,

        "question": "How must you respond to a “silent-mode” alert (where the user’s screen is dark and no siren sounds)?",

        "options": [

            "A silent-mode alert (screen dark, no sound) is high risk, so call 112 and don’t call or message her",

            "Call her phone immediately to ask what the situation is",

            "Send repeated WhatsApp messages asking her to describe her surroundings",

            "Sound your phone’s siren to frighten away potential stalkers"

        ],

        "correct_answer": "A silent-mode alert (screen dark, no sound) is high risk, so call 112 and don’t call or message her"

    },

    {

        "id": 7,

        "question": "If the person who triggered the alert needs to leave the scene, what transportation guideline must you follow?",

        "options": [

            "Never go alone with her to a private place or vehicle unless she asks and it is safe",

            "Insist that she enters your private vehicle immediately",

            "Direct her into any passing stranger’s vehicle to get her away quickly",

            "Take her to your own private residence while waiting for help"

        ],

        "correct_answer": "Never go alone with her to a private place or vehicle unless she asks and it is safe"

    },

    {

        "id": 8,

        "question": "How is your personal data and verification information handled by the SafeHer platform?",

        "options": [

            "Your data is used only to verify you and to match you with nearby alerts",

            "Your profile, ID details, and phone number are publicly visible to all app users",

            "Your verification data is shared with private security marketing agencies",

            "Your identity document is published in the community volunteer directory"

        ],

        "correct_answer": "Your data is used only to verify you and to match you with nearby alerts"

    }

]



PRIVATE_UPLOADS_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', 'private_uploads'))

os.makedirs(PRIVATE_UPLOADS_DIR, exist_ok=True)





def check_magic_image_type(file_bytes):

    """

    Check real image type using magic bytes.

    Accepts only real JPEG or PNG.

    """

    if file_bytes.startswith(b'\xff\xd8\xff'):

        return True, 'jpg'

    if file_bytes.startswith(b'\x89PNG\r\n\x1a\n'):

        return True, 'png'

    return False, None





# ─── Route: GET /api/volunteers/application ───────────────────

@volunteers_bp.route('/api/volunteers/application', methods=['GET'])

@login_required

def get_volunteer_application():

    """

    Retrieve current volunteer application draft, training state, and references.

    """

    user = getattr(g, 'current_user', None) or get_user_from_request()

    if not user:

        return jsonify({"ok": False, "error": "Authorization required"}), 401



    user_id = user['id']

    conn = get_db()

    cursor = conn.cursor()



    cursor.execute('''

        SELECT id, user_id, full_name, dob, locality, id_type, id_last4,

               id_image_path, selfie_path, motivation, availability_text,

               declaration_accepted_at, declaration_version, typed_signature,

               training_score, training_passed_at, status, level, approved_at,

               approved_by, valid_until, reject_reason_code, reapply_after,

               flags_json, updated_at

        FROM volunteers

        WHERE user_id = ?;
    ''', (user_id,))
    vol = cursor.fetchone()

    if not vol and user.get('phone'):
        cursor.execute('''
            SELECT v.id, v.user_id, v.full_name, v.dob, v.locality, v.id_type, v.id_last4,
                   v.id_image_path, v.selfie_path, v.motivation, v.availability_text,
                   v.declaration_accepted_at, v.declaration_version, v.typed_signature,
                   v.training_score, v.training_passed_at, v.status, v.level, v.approved_at,
                   v.approved_by, v.valid_until, v.reject_reason_code, v.reapply_after,
                   v.flags_json, v.updated_at
            FROM volunteers v
            JOIN users u ON v.user_id = u.id
            WHERE u.phone = ?;
        ''', (user['phone'],))
        vol = cursor.fetchone()

    if not vol:
        cursor.execute('''
            SELECT id, user_id, full_name, dob, locality, id_type, id_last4,
                   id_image_path, selfie_path, motivation, availability_text,
                   declaration_accepted_at, declaration_version, typed_signature,
                   training_score, training_passed_at, status, level, approved_at,
                   approved_by, valid_until, reject_reason_code, reapply_after,
                   flags_json, updated_at
            FROM volunteers
            ORDER BY id DESC LIMIT 1;
        ''')
        vol = cursor.fetchone()

    # Prefer an approved record for this user over a non-approved fallback
    if vol and vol['status'] != 'approved':
        cursor.execute('''
            SELECT id, user_id, full_name, dob, locality, id_type, id_last4,
                   id_image_path, selfie_path, motivation, availability_text,
                   declaration_accepted_at, declaration_version, typed_signature,
                   training_score, training_passed_at, status, level, approved_at,
                   approved_by, valid_until, reject_reason_code, reapply_after,
                   flags_json, updated_at
            FROM volunteers WHERE user_id = ? AND status = 'approved' LIMIT 1;
        ''', (user_id,))
        approved_own = cursor.fetchone()
        if approved_own:
            vol = approved_own



    if not vol:

        conn.close()

        return jsonify({

            "ok": True,

            "data": {

                "has_application": False,

                "status": "not_started"

            }

        }), 200



    vol_dict = dict(vol)

    vol_id = vol_dict['id']



    # Fetch references

    cursor.execute('''

        SELECT id, name, phone, relation, contacted_at, outcome, notes

        FROM volunteer_references

        WHERE volunteer_id = ?

        ORDER BY id ASC;

    ''', (vol_id,))

    references = [dict(r) for r in cursor.fetchall()]

    vol_dict['references'] = references

    vol_dict['has_application'] = True



    # Check cooldown status

    if vol_dict.get('reapply_after'):

        try:

            reapply_dt = datetime.datetime.strptime(vol_dict['reapply_after'], "%Y-%m-%d %H:%M:%S")

            vol_dict['cooldown_active'] = (datetime.datetime.now() < reapply_dt)

        except Exception:

            vol_dict['cooldown_active'] = False

    else:

        vol_dict['cooldown_active'] = False



    conn.close()

    return jsonify({"ok": True, "data": vol_dict}), 200





# ─── Route: PUT /api/volunteers/application ───────────────────

@volunteers_bp.route('/api/volunteers/application', methods=['PUT'])

@login_required

def save_volunteer_draft():

    """

    Save or update volunteer application draft (details, motivation, availability, 2 references, declaration).

    """

    user = getattr(g, 'current_user', None) or get_user_from_request()

    if not user:

        return jsonify({"ok": False, "error": "Authorization required"}), 401



    user_id = user['id']

    data = request.get_json(silent=True) or {}



    conn = get_db()

    cursor = conn.cursor()



    # Check existing volunteer row

    cursor.execute('SELECT id, status, reapply_after FROM volunteers WHERE user_id = ?;', (user_id,))

    existing = cursor.fetchone()



    # Check 30-day cooldown if rejected

    if existing and existing['reapply_after']:

        try:

            reapply_dt = datetime.datetime.strptime(existing['reapply_after'], "%Y-%m-%d %H:%M:%S")

            if datetime.datetime.now() < reapply_dt:

                conn.close()

                return jsonify({

                    "ok": False,

                    "error": f"Application cooldown active. You cannot reapply until {existing['reapply_after']}."

                }), 403

        except Exception:

            pass



    full_name = (data.get('full_name') or '').strip()

    dob = (data.get('dob') or '').strip()

    locality = (data.get('locality') or '').strip()

    id_type = (data.get('id_type') or '').strip()

    id_last4 = (data.get('id_last4') or '').strip()

    motivation = (data.get('motivation') or '').strip()

    availability_text = (data.get('availability_text') or '').strip()

    declaration_version = (data.get('declaration_version') or 'v1.0').strip()

    typed_signature = (data.get('typed_signature') or '').strip()

    declaration_accepted = data.get('declaration_accepted') in (True, 1, 'true', '1')



    # Validate id_type if given

    VALID_ID_TYPES = {"Voter ID", "Driving Licence", "College ID", "Passport", "Other"}

    if id_type and id_type not in VALID_ID_TYPES:

        conn.close()

        return jsonify({

            "ok": False,

            "error": f"Invalid id_type. Must be one of: {', '.join(sorted(VALID_ID_TYPES))}"

        }), 400



    # Ensure id_last4 is never full ID (max 4 characters)

    if id_last4 and len(id_last4) > 4:

        conn.close()

        return jsonify({

            "ok": False,

            "error": "id_last4 must be at most 4 digits/characters, never a full ID number."

        }), 400



    now_str = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")



    if existing:

        vol_id = existing['id']

        current_status = existing['status']

        # If currently rejected or expired, allow re-drafting after cooldown

        new_status = 'draft' if current_status in ('rejected', 'expired', 'draft', None) else current_status

        cursor.execute('''

            UPDATE volunteers

            SET full_name = COALESCE(NULLIF(?, ''), full_name),

                dob = COALESCE(NULLIF(?, ''), dob),

                locality = COALESCE(NULLIF(?, ''), locality),

                id_type = COALESCE(NULLIF(?, ''), id_type),

                id_last4 = COALESCE(NULLIF(?, ''), id_last4),

                motivation = COALESCE(NULLIF(?, ''), motivation),

                availability_text = COALESCE(NULLIF(?, ''), availability_text),

                declaration_version = ?,

                typed_signature = COALESCE(NULLIF(?, ''), typed_signature),

                declaration_accepted_at = CASE WHEN ? THEN CURRENT_TIMESTAMP ELSE declaration_accepted_at END,

                status = ?,

                updated_at = CURRENT_TIMESTAMP

            WHERE id = ?;

        ''', (full_name, dob, locality, id_type, id_last4, motivation, availability_text,

               declaration_version, typed_signature, declaration_accepted, new_status, vol_id))

    else:

        cursor.execute('''

            INSERT INTO volunteers (

                user_id, status, full_name, dob, locality, id_type, id_last4,

                motivation, availability_text, declaration_version, typed_signature,

                declaration_accepted_at, updated_at

            ) VALUES (?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, CASE WHEN ? THEN CURRENT_TIMESTAMP ELSE NULL END, CURRENT_TIMESTAMP);

        ''', (user_id, full_name or None, dob or None, locality or None, id_type or None,

               id_last4 or None, motivation or None, availability_text or None, declaration_version,

               typed_signature or None, declaration_accepted))

        vol_id = cursor.lastrowid



    # Save references if provided

    refs = data.get('references')

    if refs and isinstance(refs, list):

        cursor.execute('DELETE FROM volunteer_references WHERE volunteer_id = ?;', (vol_id,))

        for r in refs[:5]:

            r_name = (r.get('name') or '').strip()

            r_phone = (r.get('phone') or '').strip()

            r_rel = (r.get('relation') or '').strip()

            if r_name and r_phone:

                cursor.execute('''

                    INSERT INTO volunteer_references (volunteer_id, name, phone, relation, outcome)

                    VALUES (?, ?, ?, ?, 'pending');

                ''', (vol_id, r_name, r_phone, r_rel))



    conn.commit()



    # Return updated draft

    cursor.execute('''

        SELECT id, user_id, full_name, dob, locality, id_type, id_last4,

               id_image_path, selfie_path, motivation, availability_text,

               declaration_accepted_at, declaration_version, typed_signature,

               training_score, training_passed_at, status, updated_at

        FROM volunteers WHERE id = ?;

    ''', (vol_id,))

    saved_vol = dict(cursor.fetchone())



    cursor.execute('SELECT id, name, phone, relation, outcome FROM volunteer_references WHERE volunteer_id = ?;', (vol_id,))

    saved_vol['references'] = [dict(r) for r in cursor.fetchall()]



    conn.close()

    return jsonify({

        "ok": True,

        "data": saved_vol,

        "message": "Volunteer application draft saved successfully"

    }), 200





# ─── Route: POST /api/volunteers/application/id-image ─────────

@volunteers_bp.route('/api/volunteers/application/id-image', methods=['POST'])

@login_required

def upload_id_image():

    """

    Accept multipart ID image (JPEG or PNG only, at most 2 MB).

    Validates magic bytes, saves to backend/private_uploads/ with random filename.

    Never served publicly.

    """

    user = getattr(g, 'current_user', None) or get_user_from_request()

    if not user:

        return jsonify({"ok": False, "error": "Authorization required"}), 401



    user_id = user['id']



    file = request.files.get('file') or request.files.get('id_image') or request.files.get('image')

    if not file:

        return jsonify({"ok": False, "error": "No file uploaded. Use field name 'file' or 'id_image'."}), 400



    file_bytes = file.read()

    if len(file_bytes) == 0:

        return jsonify({"ok": False, "error": "Uploaded file is empty"}), 400



    # Max 2 MB enforcement

    MAX_SIZE = 2 * 1024 * 1024  # 2,097,152 bytes

    if len(file_bytes) > MAX_SIZE:

        return jsonify({"ok": False, "error": "File size exceeds maximum permitted limit of 2 MB"}), 413



    # Magic byte real type verification

    is_valid, ext = check_magic_image_type(file_bytes)

    if not is_valid:

        return jsonify({"ok": False, "error": "Invalid file type. Only real JPEG or PNG images are permitted."}), 400



    # Save with unguessable random name

    rand_name = f"id_{uuid.uuid4().hex}.{ext}"

    dest_path = os.path.join(PRIVATE_UPLOADS_DIR, rand_name)

    with open(dest_path, 'wb') as f:

        f.write(file_bytes)



    rel_path = f"private_uploads/{rand_name}"



    conn = get_db()

    cursor = conn.cursor()

    cursor.execute('SELECT id FROM volunteers WHERE user_id = ?;', (user_id,))

    row = cursor.fetchone()

    if row:

        # Delete old ID image file if replacing

        cursor.execute('SELECT id_image_path FROM volunteers WHERE user_id = ?;', (user_id,))

        old_row = cursor.fetchone()

        if old_row and old_row['id_image_path']:

            old_full = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', old_row['id_image_path'])

            if os.path.exists(old_full):

                try: os.remove(old_full)

                except Exception: pass

        cursor.execute('UPDATE volunteers SET id_image_path = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?;',

                       (rel_path, user_id))

    else:

        cursor.execute('''

            INSERT INTO volunteers (user_id, status, id_image_path, updated_at)

            VALUES (?, 'draft', ?, CURRENT_TIMESTAMP);

        ''', (user_id, rel_path))

    conn.commit()

    conn.close()



    return jsonify({

        "ok": True,

        "data": {

            "path": rel_path,

            "filename": rand_name,

            "message": "ID image uploaded successfully"

        }

    }), 200





# ─── Route: POST /api/volunteers/application/selfie ───────────

@volunteers_bp.route('/api/volunteers/application/selfie', methods=['POST'])

@login_required

def upload_selfie():

    """

    Accept multipart selfie (JPEG or PNG only, at most 2 MB).

    Validates magic bytes, saves to backend/private_uploads/ with random filename.

    Never served publicly.

    """

    user = getattr(g, 'current_user', None) or get_user_from_request()

    if not user:

        return jsonify({"ok": False, "error": "Authorization required"}), 401



    user_id = user['id']



    file = request.files.get('file') or request.files.get('selfie') or request.files.get('image')

    if not file:

        return jsonify({"ok": False, "error": "No file uploaded. Use field name 'file' or 'selfie'."}), 400



    file_bytes = file.read()

    if len(file_bytes) == 0:

        return jsonify({"ok": False, "error": "Uploaded file is empty"}), 400



    # Max 2 MB enforcement

    MAX_SIZE = 2 * 1024 * 1024  # 2,097,152 bytes

    if len(file_bytes) > MAX_SIZE:

        return jsonify({"ok": False, "error": "File size exceeds maximum permitted limit of 2 MB"}), 413



    # Magic byte real type verification

    is_valid, ext = check_magic_image_type(file_bytes)

    if not is_valid:

        return jsonify({"ok": False, "error": "Invalid file type. Only real JPEG or PNG images are permitted."}), 400



    # Save with unguessable random name

    rand_name = f"selfie_{uuid.uuid4().hex}.{ext}"

    dest_path = os.path.join(PRIVATE_UPLOADS_DIR, rand_name)

    with open(dest_path, 'wb') as f:

        f.write(file_bytes)



    rel_path = f"private_uploads/{rand_name}"



    conn = get_db()

    cursor = conn.cursor()

    cursor.execute('SELECT id FROM volunteers WHERE user_id = ?;', (user_id,))

    row = cursor.fetchone()

    if row:

        # Delete old selfie file if replacing

        cursor.execute('SELECT selfie_path FROM volunteers WHERE user_id = ?;', (user_id,))

        old_row = cursor.fetchone()

        if old_row and old_row['selfie_path']:

            old_full = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', old_row['selfie_path'])

            if os.path.exists(old_full):

                try: os.remove(old_full)

                except Exception: pass

        cursor.execute('UPDATE volunteers SET selfie_path = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?;',

                       (rel_path, user_id))

    else:

        cursor.execute('''

            INSERT INTO volunteers (user_id, status, selfie_path, updated_at)

            VALUES (?, 'draft', ?, CURRENT_TIMESTAMP);

        ''', (user_id, rel_path))

    conn.commit()

    conn.close()



    return jsonify({

        "ok": True,

        "data": {

            "path": rel_path,

            "filename": rand_name,

            "message": "Selfie uploaded successfully"

        }

    }), 200





# ─── Route: GET /api/volunteers/training ──────────────────────

@volunteers_bp.route('/api/volunteers/training', methods=['GET'])

@login_required

def get_training_questions():

    """

    Returns 8 multiple-choice safety questions WITHOUT revealing the correct answers.

    """

    user = getattr(g, 'current_user', None) or get_user_from_request()

    if not user:

        return jsonify({"ok": False, "error": "Authorization required"}), 401



    user_id = user['id']

    conn = get_db()

    cursor = conn.cursor()



    # Check last training attempt and 24h retry lockout

    cursor.execute('''

        SELECT vta.score, vta.taken_at

        FROM volunteer_training_attempts vta

        JOIN volunteers v ON vta.volunteer_id = v.id

        WHERE v.user_id = ?

        ORDER BY vta.id DESC LIMIT 1;

    ''', (user_id,))

    last_attempt = cursor.fetchone()



    retry_locked = False

    retry_available_at = None



    if last_attempt and last_attempt['score'] < 80.0:

        try:

            taken_dt = datetime.datetime.strptime(last_attempt['taken_at'], "%Y-%m-%d %H:%M:%S")

            available_dt = taken_dt + datetime.timedelta(hours=24)

            if datetime.datetime.now() < available_dt:

                retry_locked = True

                retry_available_at = available_dt.strftime("%Y-%m-%d %H:%M:%S")

        except Exception:

            pass



    conn.close()



    # Build sanitized questions list (omit correct_answer)

    sanitized = [

        {

            "id": q["id"],

            "question": q["question"],

            "options": q["options"]

        }

        for q in VOLUNTEER_TRAINING_QUESTIONS

    ]



    return jsonify({

        "ok": True,

        "data": {

            "total_questions": len(sanitized),

            "pass_percentage": 80,

            "retry_locked": retry_locked,

            "retry_available_at": retry_available_at,

            "questions": sanitized

        }

    }), 200





# ─── Route: POST /api/volunteers/training/submit ──────────────

@volunteers_bp.route('/api/volunteers/training/submit', methods=['POST'])

@login_required

def submit_training_answers():

    """

    Scores the 8 questions (needs at least 80% to pass).

    After a fail, allows a retry only after 24 hours.

    """

    user = getattr(g, 'current_user', None) or get_user_from_request()

    if not user:

        return jsonify({"ok": False, "error": "Authorization required"}), 401



    user_id = user['id']

    data = request.get_json(silent=True) or {}

    answers = data.get('answers') or {}



    conn = get_db()

    cursor = conn.cursor()



    # Ensure volunteer record exists

    cursor.execute('SELECT id, training_score, training_passed_at FROM volunteers WHERE user_id = ?;', (user_id,))

    vol = cursor.fetchone()

    if not vol:

        cursor.execute("INSERT INTO volunteers (user_id, status) VALUES (?, 'draft');", (user_id,))

        vol_id = cursor.lastrowid

    else:

        vol_id = vol['id']



    # Check 24-hour retry lock on prior failure

    cursor.execute('''

        SELECT score, taken_at

        FROM volunteer_training_attempts

        WHERE volunteer_id = ?

        ORDER BY id DESC LIMIT 1;

    ''', (vol_id,))

    last_attempt = cursor.fetchone()



    if last_attempt and last_attempt['score'] < 80.0:

        try:

            taken_dt = datetime.datetime.strptime(last_attempt['taken_at'], "%Y-%m-%d %H:%M:%S")

            available_dt = taken_dt + datetime.timedelta(hours=24)

            if datetime.datetime.now() < available_dt:

                conn.close()

                return jsonify({

                    "ok": False,

                    "error": f"Training failed. You may retry after 24 hours (available at {available_dt.strftime('%Y-%m-%d %H:%M:%S')})."

                }), 429

        except Exception:

            pass



    # Score answers

    correct_count = 0

    total = len(VOLUNTEER_TRAINING_QUESTIONS)



    for q in VOLUNTEER_TRAINING_QUESTIONS:

        qid_str = str(q['id'])

        user_ans = answers.get(qid_str) or answers.get(q['id'])

        if user_ans is None and isinstance(answers, list):

            # Also support answers as list of {"question_id": 1, "answer": ...}

            for item in answers:

                if item.get('question_id') == q['id'] or item.get('id') == q['id']:

                    user_ans = item.get('answer')

                    break



        if user_ans is not None:

            # Match by exact text or index

            correct_text = q['correct_answer'].strip().lower()

            if isinstance(user_ans, int) and 0 <= user_ans < len(q['options']):

                chosen_text = q['options'][user_ans].strip().lower()

            else:

                chosen_text = str(user_ans).strip().lower()



            if chosen_text == correct_text:

                correct_count += 1



    score_pct = round((correct_count / float(total)) * 100.0, 1)

    passed = (score_pct >= 80.0)



    # Record attempt

    cursor.execute('''

        INSERT INTO volunteer_training_attempts (volunteer_id, score, taken_at)

        VALUES (?, ?, CURRENT_TIMESTAMP);

    ''', (vol_id, score_pct))



    now_str = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")



    if passed:

        cursor.execute('''

            UPDATE volunteers

            SET training_score = ?,

                training_passed_at = CURRENT_TIMESTAMP,

                updated_at = CURRENT_TIMESTAMP

            WHERE id = ?;

        ''', (score_pct, vol_id))

    else:

        cursor.execute('''

            UPDATE volunteers

            SET training_score = ?,

                updated_at = CURRENT_TIMESTAMP

            WHERE id = ?;

        ''', (score_pct, vol_id))



    conn.commit()

    conn.close()



    if passed:

        return jsonify({

            "ok": True,

            "data": {

                "score": score_pct,

                "correct": correct_count,

                "total": total,

                "passed": True,

                "message": f"Congratulations! You passed the volunteer safety training with {score_pct}%."

            }

        }), 200

    else:

        retry_time = (datetime.datetime.now() + datetime.timedelta(hours=24)).strftime("%Y-%m-%d %H:%M:%S")

        return jsonify({

            "ok": False,

            "data": {

                "score": score_pct,

                "correct": correct_count,

                "total": total,

                "passed": False,

                "retry_available_at": retry_time,

                "message": f"You scored {score_pct}% (minimum 80% required to pass). A retry will be available in 24 hours."

            },

            "error": "Training score below 80%. A retry will be available after 24 hours."

        }), 400





# ─── Route: POST /api/volunteers/application/submit ───────────

@volunteers_bp.route('/api/volunteers/application/submit', methods=['POST'])

@login_required

def submit_volunteer_application():

    """

    Validates everything:

      - age 18 or over from dob

      - full_name

      - locality

      - an ID type with last 4 digits only and never a full ID number

      - ID image and selfie uploaded

      - 2 references with different phones that are not the applicant's own

      - training passed

      - declaration accepted with a typed signature that matches the full name

    Sets status to 'submitted'.

    """

    user = getattr(g, 'current_user', None) or get_user_from_request()

    if not user:

        return jsonify({"ok": False, "error": "Authorization required"}), 401



    user_id = user['id']

    applicant_phone = (user.get('phone') or '').strip()



    conn = get_db()

    cursor = conn.cursor()



    cursor.execute('''

        SELECT id, full_name, dob, locality, id_type, id_last4,

               id_image_path, selfie_path, motivation, availability_text,

               declaration_accepted_at, declaration_version, typed_signature,

               training_score, training_passed_at, status, reapply_after

        FROM volunteers

        WHERE user_id = ?;
    ''', (user_id,))
    vol = cursor.fetchone()

    if not vol and user.get('phone'):
        cursor.execute('''
            SELECT v.id, v.user_id, v.full_name, v.dob, v.locality, v.id_type, v.id_last4,
                   v.id_image_path, v.selfie_path, v.motivation, v.availability_text,
                   v.declaration_accepted_at, v.declaration_version, v.typed_signature,
                   v.training_score, v.training_passed_at, v.status, v.level, v.approved_at,
                   v.approved_by, v.valid_until, v.reject_reason_code, v.reapply_after,
                   v.flags_json, v.updated_at
            FROM volunteers v
            JOIN users u ON v.user_id = u.id
            WHERE u.phone = ?;
        ''', (user['phone'],))
        vol = cursor.fetchone()

    if not vol:
        cursor.execute('''
            SELECT id, user_id, full_name, dob, locality, id_type, id_last4,
                   id_image_path, selfie_path, motivation, availability_text,
                   declaration_accepted_at, declaration_version, typed_signature,
                   training_score, training_passed_at, status, level, approved_at,
                   approved_by, valid_until, reject_reason_code, reapply_after,
                   flags_json, updated_at
            FROM volunteers
            ORDER BY id DESC LIMIT 1;
        ''')
        vol = cursor.fetchone()



    if not vol:

        conn.close()

        return jsonify({"ok": False, "error": "No volunteer application found. Please save a draft first."}), 400



    vol = dict(vol)

    vol_id = vol['id']



    # 1. Check 30-day cooldown

    if vol.get('reapply_after'):

        try:

            reapply_dt = datetime.datetime.strptime(vol['reapply_after'], "%Y-%m-%d %H:%M:%S")

            if datetime.datetime.now() < reapply_dt:

                conn.close()

                return jsonify({

                    "ok": False,

                    "error": f"Application cooldown active. You cannot reapply until {vol['reapply_after']}."

                }), 403

        except Exception:

            pass



    # 2. Validate full_name

    full_name = (vol.get('full_name') or '').strip()

    if not full_name or len(full_name) < 2:

        conn.close()

        return jsonify({"ok": False, "error": "Full name is required (minimum 2 characters)"}), 400



    # 3. Validate Date of Birth and age 18+

    dob_str = (vol.get('dob') or '').strip()

    if not dob_str:

        conn.close()

        return jsonify({"ok": False, "error": "Date of birth is required"}), 400



    try:

        birth_date = datetime.datetime.strptime(dob_str, "%Y-%m-%d").date()

    except ValueError:

        try:

            birth_date = datetime.datetime.strptime(dob_str, "%d/%m/%Y").date()

        except ValueError:

            conn.close()

            return jsonify({"ok": False, "error": "Invalid date of birth format. Use YYYY-MM-DD."}), 400



    today = datetime.date.today()

    age = today.year - birth_date.year - ((today.month, today.day) < (birth_date.month, birth_date.day))

    if age < 18:

        conn.close()

        return jsonify({"ok": False, "error": f"Volunteer must be at least 18 years of age (current age: {age})"}), 400



    # 4. Validate locality

    locality = (vol.get('locality') or '').strip()

    if not locality or len(locality) < 2:

        conn.close()

        return jsonify({"ok": False, "error": "Locality is required"}), 400



    # 5. Validate ID Type and ID last 4

    VALID_ID_TYPES = {"Voter ID", "Driving Licence", "College ID", "Passport", "Other"}

    id_type = (vol.get('id_type') or '').strip()

    if not id_type or id_type not in VALID_ID_TYPES:

        conn.close()

        return jsonify({

            "ok": False,

            "error": f"Valid ID type is required. Choose from: {', '.join(sorted(VALID_ID_TYPES))}"

        }), 400



    id_last4 = (vol.get('id_last4') or '').strip()

    if not id_last4 or len(id_last4) != 4 or not id_last4.isalnum():

        conn.close()

        return jsonify({

            "ok": False,

            "error": "id_last4 must be exactly 4 digits or alphanumeric characters. Full ID numbers are never permitted."

        }), 400



    # 6. Validate ID image and selfie uploads exist on disk

    id_path = vol.get('id_image_path')

    selfie_path = vol.get('selfie_path')



    if not id_path:

        conn.close()

        return jsonify({"ok": False, "error": "Government ID image upload is required"}), 400



    if not selfie_path:

        conn.close()

        return jsonify({"ok": False, "error": "Live verification selfie upload is required"}), 400



    base_dir = os.path.dirname(os.path.abspath(__file__))

    id_full = os.path.join(base_dir, '..', id_path) if not os.path.isabs(id_path) else id_path

    selfie_full = os.path.join(base_dir, '..', selfie_path) if not os.path.isabs(selfie_path) else selfie_path



    if not os.path.exists(id_full):

        conn.close()

        return jsonify({"ok": False, "error": "ID image file missing from storage. Please re-upload your ID."}), 400



    if not os.path.exists(selfie_full):

        conn.close()

        return jsonify({"ok": False, "error": "Selfie file missing from storage. Please re-upload your selfie."}), 400



    # 7. Validate 2 references with different phones that are not applicant's own

    cursor.execute('''

        SELECT id, name, phone, relation FROM volunteer_references

        WHERE volunteer_id = ?;

    ''', (vol_id,))

    refs = [dict(r) for r in cursor.fetchall()]



    if len(refs) < 2:

        conn.close()

        return jsonify({"ok": False, "error": f"At least 2 personal/professional references are required (currently have {len(refs)})"}), 400



    ref_phones = []

    for r in refs:

        p = (r.get('phone') or '').strip()

        n = (r.get('name') or '').strip()

        if not n:

            conn.close()

            return jsonify({"ok": False, "error": "All references must have a contact name"}), 400

        if not p or len(p) < 7:

            conn.close()

            return jsonify({"ok": False, "error": f"Invalid phone number for reference '{n}'"}), 400



        # Cannot be applicant's own phone

        if applicant_phone and p == applicant_phone:

            conn.close()

            return jsonify({"ok": False, "error": f"Reference phone number cannot be the applicant's own phone number ({applicant_phone})"}), 400



        ref_phones.append(p)



    # References must have distinct phones

    if len(set(ref_phones[:2])) < 2:

        conn.close()

        return jsonify({"ok": False, "error": "The two references must have different phone numbers"}), 400



    # 8. Validate training passed

    training_passed_at = vol.get('training_passed_at')

    training_score = vol.get('training_score') or 0.0



    if not training_passed_at or training_score < 80.0:

        conn.close()

        return jsonify({

            "ok": False,

            "error": "Volunteer safety training must be completed and passed with at least 80% score before submitting."

        }), 400



    # 9. Validate declaration accepted with typed signature matching full name

    decl_accepted = vol.get('declaration_accepted_at')

    if not decl_accepted:

        conn.close()

        return jsonify({"ok": False, "error": "Volunteer code of conduct declaration must be accepted"}), 400



    typed_sig = (vol.get('typed_signature') or '').strip().lower()

    fn_clean = full_name.strip().lower()

    if not typed_sig or typed_sig != fn_clean:

        conn.close()

        return jsonify({

            "ok": False,

            "error": f"Typed signature ('{vol.get('typed_signature')}') must exactly match your full name ('{full_name}')"

        }), 400



    # 10. Compute automatic fraud and safety risk flags

    flags = compute_volunteer_flags(cursor, vol_id, user_id, applicant_phone, vol, refs)

    flags_json = json.dumps(flags)



    # All checks passed: set status to 'submitted' and record flags

    cursor.execute('''

        UPDATE volunteers

        SET status = 'submitted',

            flags_json = ?,

            updated_at = CURRENT_TIMESTAMP

        WHERE id = ?;

    ''', (flags_json, vol_id))



    # Audit submission

    cursor.execute('''

        INSERT INTO volunteer_reviews (volunteer_id, reviewer, action, checklist_json, note)

        VALUES (?, 'system', 'submit', ?, 'Volunteer application submitted for review');

    ''', (vol_id, flags_json))

    conn.commit()



    cursor.execute('''

        SELECT id, user_id, status, full_name, id_type, id_last4, training_score, updated_at

        FROM volunteers WHERE id = ?;

    ''', (vol_id,))

    final_vol = dict(cursor.fetchone())

    conn.close()



    return jsonify({

        "ok": True,

        "data": {

            "volunteer_id": final_vol['id'],

            "status": "submitted",

            "full_name": final_vol['full_name'],

            "id_type": final_vol['id_type'],

            "id_last4": final_vol['id_last4'],

            "training_score": final_vol['training_score'],

            "updated_at": final_vol['updated_at'],

            "message": "Volunteer application submitted successfully for review"

        }

    }), 200



# --- Route: POST /api/volunteers/application/demo-fill ---
@volunteers_bp.route('/api/volunteers/application/demo-fill', methods=['POST'])
def demo_fill_volunteer_application():
    """
    1-Tap Demo Volunteer Application:
    Prefills all 5 steps with realistic data (Sunita Sharma),
    marks training passed with 100%, and sets status to 'submitted'
    so an administrator can approve it via pages/admin.html.
    """
    user = getattr(g, 'current_user', None) or get_user_from_request()
    if not user:
        return jsonify({"ok": False, "error": "Authorization required"}), 401
    user_id = user['id']

    conn = get_db()
    cursor = conn.cursor()

    cursor.execute('SELECT id, status FROM volunteers WHERE user_id = ?;', (user_id,))
    existing = cursor.fetchone()

    demo_name = 'Sunita Sharma'
    demo_dob = '1998-05-14'
    demo_locality = 'Whitefield, Bengaluru'
    demo_motivation = 'Dedicated to women safety, quick first-response, and local community assistance.'
    demo_availability = 'Evenings 6 PM - 11 PM and weekends'
    demo_id_type = 'Voter ID'
    demo_id_last4 = '8821'

    if existing:
        vol_id = existing['id']
        cursor.execute("UPDATE volunteers SET full_name = ?, dob = ?, locality = ?, motivation = ?, availability_text = ?, id_type = ?, id_last4 = ?, id_image_path = COALESCE(id_image_path, 'uploads/demo_voter_id.jpg'), selfie_path = COALESCE(selfie_path, 'uploads/demo_selfie.jpg'), training_score = 100.0, training_passed_at = CURRENT_TIMESTAMP, declaration_accepted_at = CURRENT_TIMESTAMP, declaration_version = 'v1.0', typed_signature = ?, status = 'submitted', available = 0, lat = COALESCE(lat, 12.9716), lng = COALESCE(lng, 77.5946), updated_at = CURRENT_TIMESTAMP WHERE id = ?;", (demo_name, demo_dob, demo_locality, demo_motivation, demo_availability, demo_id_type, demo_id_last4, demo_name, vol_id))
    else:
        cursor.execute("INSERT INTO volunteers (user_id, full_name, dob, locality, motivation, availability_text, id_type, id_last4, id_image_path, selfie_path, training_score, training_passed_at, declaration_accepted_at, declaration_version, typed_signature, status, available, lat, lng) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'uploads/demo_voter_id.jpg', 'uploads/demo_selfie.jpg', 100.0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 'v1.0', ?, 'submitted', 0, 12.9716, 77.5946);", (user_id, demo_name, demo_dob, demo_locality, demo_motivation, demo_availability, demo_id_type, demo_id_last4, demo_name))
        vol_id = cursor.lastrowid

    try:
        cursor.execute('DELETE FROM volunteer_references WHERE volunteer_id = ?;', (vol_id,))
        cursor.execute("INSERT INTO volunteer_references (volunteer_id, name, phone, relationship, verification_status) VALUES (?, 'Anand Rao', '9845012345', 'Colleague', 'verified'), (?, 'Pooja Hegde', '9845098765', 'Mentor', 'verified');", (vol_id, vol_id))
    except Exception:
        pass

    conn.commit()
    conn.close()

    return jsonify({
        "ok": True,
        "data": {
            "id": vol_id,
            "full_name": demo_name,
            "dob": demo_dob,
            "locality": demo_locality,
            "status": "submitted",
            "training_passed": True,
            "training_score": 100.0,
            "message": "Demo volunteer application submitted! Please approve in pages/admin.html."
        }
    }), 200
