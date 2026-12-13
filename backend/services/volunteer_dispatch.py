# backend/services/volunteer_dispatch.py – Connected SOS-to-Volunteer Dispatch, Tracking & Transactional Lifecycle
import datetime
import math
import os
import secrets
import threading

from db import get_db
from logger import app_logger

try:
    from services.events import log_event
except ImportError:
    from backend.services.events import log_event

try:
    from routes.push import get_vapid_config, send_single_push
except ImportError:
    from backend.routes.push import get_vapid_config, send_single_push


def get_search_radius_km():
    try:
        return max(0.5, min(25.0, float(os.getenv('VOLUNTEER_SEARCH_RADIUS_KM', '5.0'))))
    except (TypeError, ValueError):
        return 5.0


def get_location_max_age_minutes():
    try:
        return max(5, min(1440, int(os.getenv('VOLUNTEER_LOCATION_MAX_AGE_MINUTES', '120'))))
    except (TypeError, ValueError):
        return 120


def get_request_ttl_seconds():
    try:
        return max(60, min(1800, int(os.getenv('VOLUNTEER_REQUEST_TTL_SECONDS', '300'))))
    except (TypeError, ValueError):
        return 300


def get_assignment_mode():
    mode = (os.getenv('VOLUNTEER_ASSIGNMENT_MODE', 'single') or 'single').strip().lower()
    return 'multi' if mode == 'multi' else 'single'


def haversine_km(lat1, lon1, lat2, lon2):
    r = 6371.0
    dlat = math.radians(lat2 - lat1)
    dlon = math.radians(lon2 - lon1)
    a = (
        math.sin(dlat / 2.0) ** 2
        + math.cos(math.radians(lat1)) * math.cos(math.radians(lat2)) * math.sin(dlon / 2.0) ** 2
    )
    return r * 2.0 * math.atan2(math.sqrt(a), math.sqrt(1.0 - a))


def format_distance_band(dist_km):
    if dist_km is None:
        return "Nearby"
    if dist_km < 0.5:
        return "under 500m"
    if dist_km < 1.3:
        return "about 1 km"
    if dist_km < 1.7:
        return "about 1.5 km"
    if dist_km < 2.5:
        return "about 2 km"
    return f"about {round(dist_km, 1)} km"


def expire_stale_requests(cursor, conn=None):
    """Expire open pending/viewed volunteer requests past TTL or tied to non-active alerts."""
    cursor.execute('''
        UPDATE volunteer_requests
        SET request_status = 'expired'
        WHERE request_status IN ('pending', 'viewed', 'closed_claimed')
          AND datetime(expires_at) <= datetime('now');
    ''')
    cursor.execute('''
        UPDATE volunteer_requests
        SET request_status = CASE
            WHEN request_status = 'accepted' THEN 'completed'
            ELSE 'cancelled_by_sos'
        END,
        completed_at = COALESCE(completed_at, CURRENT_TIMESTAMP)
        WHERE request_status IN ('pending', 'viewed', 'accepted', 'closed_claimed')
          AND alert_id IN (SELECT id FROM alerts WHERE status != 'active');
    ''')
    if conn is not None:
        conn.commit()


def cancel_requests_for_alert(cursor, alert_id, resolved_by_pin=True):
    """Cleanly cancel or complete open volunteer requests when the SOS alert ends."""
    cursor.execute('''
        UPDATE volunteer_requests
        SET request_status = CASE
            WHEN request_status = 'accepted' AND ? = 1 THEN 'completed'
            ELSE 'cancelled_by_sos'
        END,
        completed_at = COALESCE(completed_at, CURRENT_TIMESTAMP)
        WHERE alert_id = ?
          AND request_status IN ('pending', 'viewed', 'accepted', 'closed_claimed');
    ''', (1 if resolved_by_pin else 0, alert_id))
    cursor.execute('''
        UPDATE alerts
        SET volunteer_search_status = 'cancelled'
        WHERE id = ? AND volunteer_search_status != 'volunteer_accepted';
    ''', (alert_id,))


def find_eligible_volunteers(cursor, alert_id, alert_mode, alert_lat, alert_lng, exclude_user_id, location_available=True):
    """
    Strictly select verified, available, unexpired volunteers with fresh GPS within configured radius.
    Returns (eligible_list, reason_code).
    """
    if not location_available or alert_lat is None or alert_lng is None:
        return [], 'location_unavailable'

    radius_km = get_search_radius_km()
    max_age_mins = get_location_max_age_minutes()

    cursor.execute('''
        SELECT v.id AS volunteer_id, v.user_id, v.lat, v.lng, v.level, v.valid_until,
               COALESCE(v.location_updated_at, v.updated_at) AS loc_ts
        FROM volunteers v
        WHERE v.status = 'approved'
          AND v.available = 1
          AND (v.valid_until IS NULL OR datetime(v.valid_until) > datetime('now'))
          AND v.user_id != ?
          AND v.lat IS NOT NULL AND v.lng IS NOT NULL
          AND COALESCE(v.location_updated_at, v.updated_at) >= datetime('now', ?);
    ''', (exclude_user_id, f'-{int(max_age_mins)} minutes'))
    candidates = [dict(r) for r in cursor.fetchall()]

    # Fetch existing volunteer_requests so we never re-notify or overwrite declines/accepts
    cursor.execute('SELECT volunteer_id FROM volunteer_requests WHERE alert_id = ?;', (alert_id,))
    existing_vols = {r['volunteer_id'] for r in cursor.fetchall()}

    eligible = []
    for vol in candidates:
        if vol['volunteer_id'] in existing_vols:
            continue
        if alert_mode == 'silent' and (vol.get('level') or 'provisional') != 'trusted':
            continue

        dist_km = haversine_km(float(alert_lat), float(alert_lng), float(vol['lat']), float(vol['lng']))
        if dist_km > radius_km:
            continue

        vol['distance_km'] = round(dist_km, 2)
        vol['distance_band'] = format_distance_band(dist_km)
        if (vol.get('level') or 'provisional') == 'provisional':
            vol['approx_lat'] = round(round(float(alert_lat) / 0.003) * 0.003, 5)
            vol['approx_lng'] = round(round(float(alert_lng) / 0.003) * 0.003, 5)
        else:
            vol['approx_lat'] = None
            vol['approx_lng'] = None
        eligible.append(vol)

    eligible.sort(key=lambda x: x['distance_km'])
    return eligible, ('requests_created' if eligible else 'no_volunteers_eligible')


def _deliver_web_pushes_for_requests(req_push_jobs, alert_id, alert_mode, exclude_user_id):
    """Send actual Web Push payloads and record true delivery outcomes per request."""
    if not req_push_jobs:
        return
    conn = None
    try:
        conn = get_db()
        cursor = conn.cursor()
        delivered_reqs = 0
        for job in req_push_jobs:
            req_id = job['req_id']
            subs = job['subs']
            payload = {
                "title": "Emergency SOS nearby",
                "body": f"Verified volunteer help requested ({job['distance_band']}). Tap to review & respond.",
                "tag": f"safeher-vol-req-{alert_id}",
                "silent": (alert_mode == 'silent'),
                "data": {
                    "screen": "volunteers",
                    "alert_id": alert_id,
                    "request_id": req_id,
                    "distance_band": job['distance_band']
                }
            }
            any_ok = False
            last_err = None
            for sub in subs:
                ok, err = send_single_push(sub, payload)
                if ok:
                    any_ok = True
                else:
                    last_err = err

            if any_ok:
                delivered_reqs += 1
                cursor.execute('''
                    UPDATE volunteer_requests
                    SET notification_status = 'push_delivered',
                        notified_at = CURRENT_TIMESTAMP,
                        notification_error = NULL
                    WHERE id = ?;
                ''', (req_id,))
            else:
                cursor.execute('''
                    UPDATE volunteer_requests
                    SET notification_status = 'push_failed',
                        notified_at = CURRENT_TIMESTAMP,
                        notification_error = ?
                    WHERE id = ?;
                ''', ((last_err or 'Web Push delivery failed')[:200], req_id))

        if delivered_reqs > 0:
            try:
                log_event(
                    user_id=exclude_user_id,
                    type='push_sent',
                    actor='system',
                    detail={'volunteer_requests_delivered': delivered_reqs},
                    alert_id=alert_id,
                    cursor=cursor
                )
            except Exception:
                pass
        conn.commit()
    except Exception as err:
        app_logger.error(f"[VOLUNTEER PUSH WORKER ERROR] alert_id={alert_id}: {err}")
    finally:
        if conn:
            try:
                conn.close()
            except Exception:
                pass


def dispatch_volunteer_requests_for_alert(alert_id, alert_mode, alert_lat, alert_lng, exclude_user_id, location_available=True):
    """
    Create persistent SOS assistance requests for eligible nearby verified volunteers,
    queue them in the volunteer polling inbox, and attempt real Web Push delivery.
    Never fails SOS creation if push/volunteer matching fails.
    """
    if alert_mode == 'uneasy':
        return {"search_status": "skipped_uneasy", "eligible_count": 0, "requests_created": 0}

    ttl_secs = get_request_ttl_seconds()
    expires_modifier = f'+{int(ttl_secs)} seconds'
    priv_key, pub_key, _ = get_vapid_config()
    vapid_configured = bool(priv_key and pub_key)

    conn = get_db()
    cursor = conn.cursor()
    expire_stale_requests(cursor, conn)

    eligible, search_status = find_eligible_volunteers(
        cursor, alert_id, alert_mode, alert_lat, alert_lng, exclude_user_id, location_available=location_available
    )

    if not eligible:
        cursor.execute(
            "UPDATE alerts SET volunteer_search_status = ? WHERE id = ?;",
            (search_status, alert_id)
        )
        conn.commit()
        conn.close()
        return {
            "search_status": search_status,
            "eligible_count": 0,
            "requests_created": 0,
            "vapid_configured": vapid_configured
        }

    push_jobs = []
    created_count = 0

    for vol in eligible:
        cursor.execute('''
            SELECT id, user_id, endpoint, p256dh, auth
            FROM push_subscriptions
            WHERE user_id = ?;
        ''', (vol['user_id'],))
        subs = [dict(s) for s in cursor.fetchall()]

        if not vapid_configured:
            chan = 'inbox_poll'
            n_status = 'unconfigured'
            n_err = 'VAPID keys missing on server; available in volunteer polling inbox only'
        elif not subs:
            chan = 'inbox_poll'
            n_status = 'queued_inbox'
            n_err = 'Volunteer has not subscribed to browser Web Push; queued in live polling inbox'
        else:
            chan = 'web_push+inbox'
            n_status = 'push_attempted'
            n_err = None

        cursor.execute('''
            INSERT OR IGNORE INTO volunteer_requests (
                alert_id, volunteer_id, distance_km, distance_band, approx_lat, approx_lng,
                request_status, notification_channel, notification_status, notification_error,
                expires_at, notified_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, datetime('now', ?), CURRENT_TIMESTAMP);
        ''', (
            alert_id, vol['volunteer_id'], vol['distance_km'], vol['distance_band'],
            vol['approx_lat'], vol['approx_lng'], chan, n_status, n_err, expires_modifier
        ))
        if cursor.rowcount > 0:
            created_count += 1
            req_id = cursor.lastrowid
            if chan == 'web_push+inbox' and subs:
                push_jobs.append({'req_id': req_id, 'subs': subs, 'distance_band': vol['distance_band']})

    cursor.execute(
        "UPDATE alerts SET volunteer_search_status = 'requests_created' WHERE id = ?;",
        (alert_id,)
    )
    if created_count > 0:
        try:
            log_event(
                user_id=exclude_user_id,
                type='volunteer_notified',
                actor='system',
                detail={'requests_created': created_count, 'radius_km': get_search_radius_km()},
                alert_id=alert_id,
                cursor=cursor
            )
        except Exception:
            pass

    conn.commit()
    conn.close()

    if push_jobs:
        if os.getenv('TESTING') == 'true':
            _deliver_web_pushes_for_requests(push_jobs, alert_id, alert_mode, exclude_user_id)
        else:
            t = threading.Thread(
                target=_deliver_web_pushes_for_requests,
                args=(push_jobs, alert_id, alert_mode, exclude_user_id),
                daemon=True
            )
            t.start()

    return {
        "search_status": "requests_created",
        "eligible_count": len(eligible),
        "requests_created": created_count,
        "push_attempted": len(push_jobs),
        "vapid_configured": vapid_configured
    }


def build_alert_volunteer_summary(cursor, alert_id):
    """Build a strictly factual summary of volunteer request states for the SOS screen."""
    expire_stale_requests(cursor)
    cursor.execute('''
        SELECT status, volunteer_search_status, COALESCE(location_available, 1) AS location_available
        FROM alerts WHERE id = ?;
    ''', (alert_id,))
    a_row = cursor.fetchone()
    if not a_row:
        return {"volunteer_search_status": "unknown", "counts": {}, "status_message": "Alert not found"}

    cursor.execute('''
        SELECT request_status, notification_status
        FROM volunteer_requests
        WHERE alert_id = ?;
    ''', (alert_id,))
    rows = [dict(r) for r in cursor.fetchall()]

    counts = {
        "requests_created": len(rows),
        "pending": 0,
        "viewed": 0,
        "accepted": 0,
        "declined": 0,
        "expired": 0,
        "cancelled": 0,
        "completed": 0,
        "push_delivered": 0,
        "push_failed": 0,
        "queued_inbox": 0,
        "unconfigured": 0
    }
    for r in rows:
        rs = r['request_status']
        if rs in counts:
            counts[rs] += 1
        elif rs in ('cancelled_by_sos', 'cancelled_assistance', 'closed_claimed'):
            counts['cancelled'] += 1
        ns = r['notification_status']
        if ns in counts:
            counts[ns] += 1

    alert_status = a_row['status']
    loc_avail = bool(a_row['location_available'])
    stored_search_status = a_row['volunteer_search_status'] or 'pending'

    if alert_status != 'active':
        derived_status = 'cancelled' if counts['accepted'] == 0 else 'completed'
        msg = 'Assistance request closed because SOS ended.'
    elif counts['accepted'] > 0:
        derived_status = 'volunteer_accepted'
        msg = f"{counts['accepted']} verified volunteer confirmed acceptance. Verify the 4-digit code on arrival."
    elif not loc_avail:
        derived_status = 'location_unavailable'
        msg = 'Location unavailable — cannot match nearby volunteers without GPS. Trusted contacts and 112 remain active.'
    elif counts['requests_created'] == 0:
        derived_status = 'no_volunteers_eligible'
        msg = 'No nearby verified volunteers currently available within search radius. Contacts & 112 remain active.'
    elif (counts['pending'] + counts['viewed']) == 0 and counts['expired'] > 0:
        derived_status = 'request_expired'
        msg = 'Volunteer request window expired without acceptance. Please call 112 directly if in immediate danger.'
    elif (counts['pending'] + counts['viewed']) == 0 and counts['declined'] > 0:
        derived_status = 'no_volunteers_eligible'
        msg = 'Nearby volunteers declined or could not assist. Please call 112 directly.'
    elif counts['viewed'] > 0:
        derived_status = 'waiting_for_response'
        msg = f"Request viewed by {counts['viewed']} nearby verified volunteer(s); awaiting accept/decline."
    elif counts['push_failed'] > 0 and counts['push_delivered'] == 0 and counts['queued_inbox'] == 0:
        derived_status = 'notification_delivery_failed'
        msg = 'Push notification delivery failed; request remains in active volunteer polling inbox.'
    else:
        derived_status = 'requests_created' if stored_search_status == 'requests_created' else 'waiting_for_response'
        if counts['push_delivered'] > 0:
            msg = f"Request sent ({counts['push_delivered']} Web Push delivered, {counts['queued_inbox'] + counts['push_delivered']} in active inbox). Waiting for response..."
        else:
            msg = f"Request queued for {counts['requests_created']} nearby verified volunteer(s) via active app inbox (Web Push unavailable/unsubscribed)."

    return {
        "volunteer_search_status": derived_status,
        "status_message": msg,
        "assignment_mode": get_assignment_mode(),
        "search_radius_km": get_search_radius_km(),
        "counts": counts
    }
