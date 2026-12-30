# backend/test_sos_volunteer_integration.py – End-to-End SOS <-> Volunteer Integration Tests (15 Scenarios)
import datetime
import json
import os
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

# Isolated temporary SQLite DB before importing app/db (when running standalone or first in suite)
_tmp_db = tempfile.NamedTemporaryFile(prefix='safeher_vol_int_', suffix='.db', delete=False)
_tmp_db.close()
os.environ.setdefault('DATABASE_PATH', _tmp_db.name)
os.environ['TESTING'] = 'true'
os.environ['DISABLE_SCHEDULER'] = '1'
os.environ['ADMIN_REVIEWERS'] = 'Admin:safeher-admin-secret-key-123'
os.environ['VOLUNTEER_SEARCH_RADIUS_KM'] = '5.0'
os.environ['VOLUNTEER_LOCATION_MAX_AGE_MINUTES'] = '120'
os.environ['VOLUNTEER_REQUEST_TTL_SECONDS'] = '300'
os.environ['VOLUNTEER_ASSIGNMENT_MODE'] = 'single'

from app import app
from db import get_db, init_db
import jwt
from routes.auth import SECRET_KEY
from werkzeug.security import generate_password_hash


ADMIN_HEADERS = {'X-Admin-Key': 'safeher-admin-secret-key-123'}


class TestSOSVolunteerIntegration(unittest.TestCase):
    _global_seq = 0

    @classmethod
    def setUpClass(cls):
        init_db()

    @classmethod
    def tearDownClass(cls):
        try:
            os.remove(_tmp_db.name)
        except OSError:
            pass

    def setUp(self):
        app.config['TESTING'] = True
        self.client = app.test_client()
        self.victim_lat = 12.9716
        self.victim_lng = 77.5946
        self._seq = 0

        conn = get_db()
        cursor = conn.cursor()
        for tbl in (
            'volunteer_requests',
            'responses',
            'push_subscriptions',
            'alerts',
            'volunteers',
            'volunteer_applications',
            'audit_logs',
            'events',
            'rate_limits',
            'contacts',
        ):
            try:
                cursor.execute(f'DELETE FROM {tbl};')
            except Exception:
                pass
        conn.commit()
        conn.close()

    def _create_user(self, label, pin='1234', duress_pin='9999'):
        TestSOSVolunteerIntegration._global_seq += 1
        seq = TestSOSVolunteerIntegration._global_seq
        uid_tag = f"{label}_{seq}"
        email = f"{uid_tag}@test.local"
        conn = get_db()
        cursor = conn.cursor()
        cursor.execute(
            "INSERT INTO users (name, email, phone, password_hash, pin_hash, duress_pin_hash) VALUES (?, ?, ?, ?, ?, ?);",
            (
                label,
                email,
                f"+919001{seq:06d}",
                generate_password_hash('TestPass123!'),
                generate_password_hash(pin),
                generate_password_hash(duress_pin),
            ),
        )
        user_id = cursor.lastrowid
        conn.commit()
        conn.close()
        token = jwt.encode(
            {'user_id': user_id, 'exp': datetime.datetime.utcnow() + datetime.timedelta(hours=2)},
            SECRET_KEY,
            algorithm='HS256',
        )
        if isinstance(token, bytes):
            token = token.decode('utf-8')
        return user_id, {'Authorization': f'Bearer {token}', 'Content-Type': 'application/json'}

    def _create_approved_volunteer(
        self,
        label='Vol',
        lat=12.9750,
        lng=77.5960,
        available=1,
        level='trusted',
        status='approved',
        loc_minutes_ago=0,
        expired_valid_until=False,
    ):
        user_id, headers = self._create_user(label)
        conn = get_db()
        cursor = conn.cursor()
        valid_until = (
            (datetime.datetime.utcnow() - datetime.timedelta(days=1)).strftime('%Y-%m-%d %H:%M:%S')
            if expired_valid_until
            else (datetime.datetime.utcnow() + datetime.timedelta(days=30)).strftime('%Y-%m-%d %H:%M:%S')
        )
        loc_ts = (datetime.datetime.utcnow() - datetime.timedelta(minutes=loc_minutes_ago)).strftime('%Y-%m-%d %H:%M:%S')
        cursor.execute(
            '''
            INSERT INTO volunteers (user_id, full_name, status, available, lat, lng, level, valid_until, location_updated_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
            ''',
            (user_id, label, status, available, lat, lng, level, valid_until, loc_ts, loc_ts),
        )
        vol_id = cursor.lastrowid
        conn.commit()
        conn.close()
        return user_id, vol_id, headers

    def _add_push_subscription(self, user_id, endpoint='https://push.example.test/sub/1'):
        conn = get_db()
        cursor = conn.cursor()
        cursor.execute(
            "INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES (?, ?, 'p256dh_key', 'auth_key');",
            (user_id, endpoint),
        )
        conn.commit()
        conn.close()

    def _trigger_sos(self, headers, mode='normal', lat=None, lng=None, location_available=True, client_request_id=None):
        payload = {'mode': mode, 'location_available': location_available}
        if lat is not None and lng is not None:
            payload['lat'] = lat
            payload['lng'] = lng
        elif location_available:
            payload['lat'] = self.victim_lat
            payload['lng'] = self.victim_lng
        if client_request_id:
            payload['client_request_id'] = client_request_id
        return self.client.post('/api/alerts', json=payload, headers=headers)

    # 1. Nearby verified available volunteer receives request + Web Push attempt tracked
    def test_01_nearby_verified_available_volunteer_receives_request_and_push_tracked(self):
        _, victim_h = self._create_user('Victim1')
        vol_uid, vol_id, vol_h = self._create_approved_volunteer('Vol1', lat=12.9760, lng=77.5960, available=1, level='trusted')
        self._add_push_subscription(vol_uid, 'https://push.example.test/sub/ok1')

        with patch('services.volunteer_dispatch.send_single_push', return_value=(True, None)) as mock_push:
            res = self._trigger_sos(victim_h, client_request_id='req-sc01')
            self.assertEqual(res.status_code, 201)
            data = res.get_json()['data']
            alert_id = data['id']
            self.assertEqual(data['volunteer_dispatch']['search_status'], 'requests_created')
            self.assertEqual(data['volunteer_dispatch']['requests_created'], 1)
            self.assertTrue(mock_push.called)

        # Volunteer polls inbox and sees request + viewed transition
        inbox_res = self.client.get('/api/volunteers/requests', headers=vol_h)
        self.assertEqual(inbox_res.status_code, 200)
        inbox = inbox_res.get_json()
        self.assertEqual(len(inbox['data']), 1)
        req_item = inbox['data'][0]
        self.assertEqual(req_item['alert_id'], alert_id)
        self.assertEqual(req_item['notification_status'], 'push_delivered')
        self.assertIsNotNone(req_item['request_id'])
        self.assertGreater(req_item['remaining_seconds'], 0)

        # Victim checks alert volunteer status
        st_res = self.client.get(f'/api/alerts/{alert_id}/status', headers=victim_h)
        st = st_res.get_json()['data']
        self.assertEqual(st['requests_counts']['requests_created'], 1)
        self.assertEqual(st['requests_counts']['push_delivered'], 1)

    # 2. Unavailable volunteer (available=0) skipped
    def test_02_unavailable_volunteer_is_skipped(self):
        _, victim_h = self._create_user('Victim2')
        self._create_approved_volunteer('VolOff', lat=12.9730, lng=77.5950, available=0)

        res = self._trigger_sos(victim_h, client_request_id='req-sc02')
        self.assertEqual(res.status_code, 201)
        data = res.get_json()['data']
        self.assertEqual(data['volunteer_dispatch']['search_status'], 'no_volunteers_eligible')
        self.assertEqual(data['volunteer_dispatch']['requests_created'], 0)

        st = self.client.get(f"/api/alerts/{data['id']}/status", headers=victim_h).get_json()['data']
        self.assertEqual(st['volunteer_search_status'], 'no_volunteers_eligible')

    # 3. Out-of-radius volunteer (> 5 km) skipped
    def test_03_out_of_radius_volunteer_is_skipped(self):
        _, victim_h = self._create_user('Victim3')
        # ~11 km north of Bengaluru center
        _, _, far_h = self._create_approved_volunteer('VolFar', lat=13.0716, lng=77.5946, available=1)

        res = self._trigger_sos(victim_h, client_request_id='req-sc03')
        self.assertEqual(res.status_code, 201)
        self.assertEqual(res.get_json()['data']['volunteer_dispatch']['search_status'], 'no_volunteers_eligible')

        inbox = self.client.get('/api/volunteers/requests', headers=far_h).get_json()
        self.assertEqual(inbox['data'], [])

    # 4. Missing volunteer location (lat=None, lng=None) skipped
    def test_04_missing_volunteer_location_is_skipped(self):
        _, victim_h = self._create_user('Victim4')
        self._create_approved_volunteer('VolNoGPS', lat=None, lng=None, available=1)

        res = self._trigger_sos(victim_h, client_request_id='req-sc04')
        self.assertEqual(res.status_code, 201)
        self.assertEqual(res.get_json()['data']['volunteer_dispatch']['search_status'], 'no_volunteers_eligible')

    # 5. Unverified volunteer skipped AND cannot self-approve or access requests inbox
    def test_05_unverified_volunteer_is_skipped_and_cannot_self_approve_or_read_inbox(self):
        _, victim_h = self._create_user('Victim5')
        _, _, unverified_h = self._create_approved_volunteer('VolPending', lat=12.9730, lng=77.5950, available=1, status='pending')

        # Attempt bypass via auto_approve / status='approved' -> ignored by backend
        bypass_res = self.client.post(
            '/api/volunteers/status',
            json={'available': True, 'auto_approve': True, 'status': 'approved', 'lat': 12.9730, 'lng': 77.5950},
            headers=unverified_h,
        )
        self.assertEqual(bypass_res.status_code, 200)
        b_data = bypass_res.get_json()['data']
        self.assertFalse(b_data['available'])
        self.assertEqual(b_data['status'], 'pending')
        self.assertFalse(b_data['eligible_for_alerts'])

        # Inbox returns empty & approval_status='pending'
        inbox = self.client.get('/api/volunteers/requests', headers=unverified_h).get_json()
        self.assertEqual(inbox['approval_status'], 'pending')
        self.assertEqual(inbox['data'], [])

        # SOS does not dispatch to unverified volunteer, and direct /respond fails 403
        res = self._trigger_sos(victim_h, client_request_id='req-sc05')
        self.assertEqual(res.status_code, 201)
        alert_id = res.get_json()['data']['id']
        self.assertEqual(res.get_json()['data']['volunteer_dispatch']['requests_created'], 0)
        resp_forbidden = self.client.post(f'/api/alerts/{alert_id}/respond', json={'status': 'coming'}, headers=unverified_h)
        self.assertEqual(resp_forbidden.status_code, 403)

    # 6. Volunteer accepts -> accepted, 4-digit code, exact coords revealed, victim status updated
    def test_06_volunteer_accepts_reveals_exact_location_and_updates_victim_status(self):
        _, victim_h = self._create_user('Victim6')
        _, _, vol_h = self._create_approved_volunteer('VolProv', lat=12.9760, lng=77.5960, available=1, level='provisional')

        alert_id = self._trigger_sos(victim_h, client_request_id='req-sc06').get_json()['data']['id']

        # Before accept: provisional volunteer gets approximate coords and no exact lat/lng
        inbox_before = self.client.get('/api/volunteers/requests', headers=vol_h).get_json()['data']
        self.assertEqual(len(inbox_before), 1)
        req_id = inbox_before[0]['request_id']
        self.assertFalse(inbox_before[0]['responded'])
        self.assertIsNone(inbox_before[0]['lat'])
        self.assertIsNotNone(inbox_before[0]['approximate_lat'])

        # Accept via request endpoint
        acc_res = self.client.post(f'/api/volunteer-requests/{req_id}/respond', json={'status': 'coming'}, headers=vol_h)
        self.assertEqual(acc_res.status_code, 200)
        acc_data = acc_res.get_json()['data']
        self.assertEqual(acc_data['status'], 'coming')
        self.assertEqual(len(acc_data['verification_code']), 4)

        # After accept: exact victim coords revealed + 4-digit code shown on both sides
        inbox_after = self.client.get('/api/volunteers/requests', headers=vol_h).get_json()['data'][0]
        self.assertTrue(inbox_after['responded'])
        self.assertAlmostEqual(inbox_after['lat'], self.victim_lat, places=4)
        self.assertAlmostEqual(inbox_after['lng'], self.victim_lng, places=4)

        st = self.client.get(f'/api/alerts/{alert_id}/status', headers=victim_h).get_json()['data']
        self.assertEqual(st['volunteer_search_status'], 'volunteer_accepted')
        self.assertEqual(st['volunteers_coming'], 1)
        self.assertEqual(st['responders'][0]['verification_code'], acc_data['verification_code'])

    # 7. Volunteer declines -> declined, alert stays open for another eligible volunteer
    def test_07_volunteer_declines_keeps_alert_open_for_other_volunteer(self):
        _, victim_h = self._create_user('Victim7')
        _, _, v1_h = self._create_approved_volunteer('VolDecline', lat=12.9730, lng=77.5950, available=1)
        _, _, v2_h = self._create_approved_volunteer('VolBackup', lat=12.9770, lng=77.5980, available=1)

        alert_id = self._trigger_sos(victim_h, client_request_id='req-sc07').get_json()['data']['id']

        v1_reqs = self.client.get('/api/volunteers/requests', headers=v1_h).get_json()['data']
        self.assertEqual(len(v1_reqs), 1)
        dec_res = self.client.post(
            f"/api/volunteer-requests/{v1_reqs[0]['request_id']}/respond",
            json={'status': 'cannot'},
            headers=v1_h,
        )
        self.assertEqual(dec_res.status_code, 200)

        # v2 still sees active pending request and can accept
        v2_reqs = self.client.get('/api/volunteers/requests', headers=v2_h).get_json()['data']
        self.assertEqual(len(v2_reqs), 1)
        self.assertEqual(self.client.post(f"/api/volunteer-requests/{v2_reqs[0]['request_id']}/respond", json={'status': 'coming'}, headers=v2_h).status_code, 200)

        st = self.client.get(f'/api/alerts/{alert_id}/status', headers=victim_h).get_json()['data']
        self.assertEqual(st['requests_counts']['declined'], 1)
        self.assertEqual(st['requests_counts']['accepted'], 1)
        self.assertEqual(st['volunteer_search_status'], 'volunteer_accepted')

    # 8. Request TTL expires -> marked expired, volunteer no longer sees open request
    def test_08_request_ttl_expires_and_updates_victim_status(self):
        _, victim_h = self._create_user('Victim8')
        _, _, vol_h = self._create_approved_volunteer('VolSlow', lat=12.9730, lng=77.5950, available=1)

        alert_id = self._trigger_sos(victim_h, client_request_id='req-sc08').get_json()['data']['id']

        conn = get_db()
        cursor = conn.cursor()
        cursor.execute("UPDATE volunteer_requests SET expires_at = datetime('now', '-5 seconds') WHERE alert_id = ?;", (alert_id,))
        conn.commit()
        conn.close()

        st = self.client.get(f'/api/alerts/{alert_id}/status', headers=victim_h).get_json()['data']
        self.assertEqual(st['volunteer_search_status'], 'request_expired')
        self.assertEqual(st['requests_counts']['expired'], 1)

        inbox = self.client.get('/api/volunteers/requests', headers=vol_h).get_json()['data']
        self.assertEqual(inbox, [])

    # 9. SOS cancelled (PIN 1234) cancels open requests; Duress PIN (9999) keeps alert & requests active
    def test_09_sos_cancel_by_normal_pin_cancels_requests_while_duress_pin_keeps_active(self):
        _, victim_h = self._create_user('Victim9', pin='1234', duress_pin='9999')
        _, _, vol_h = self._create_approved_volunteer('VolEndTest', lat=12.9730, lng=77.5950, available=1)

        alert_id = self._trigger_sos(victim_h, client_request_id='req-sc09').get_json()['data']['id']

        # Owner sees active alert via /api/alerts/active; volunteer with 0 alerts never sees victim's alerts
        act_owner = self.client.get('/api/alerts/active', headers=victim_h).get_json()['data']
        self.assertEqual(act_owner['id'], alert_id)
        self.assertIsNone(self.client.get('/api/alerts/active', headers=vol_h).get_json()['data'])
        self.assertEqual(self.client.get('/api/alerts', headers=vol_h).get_json()['data'], [])

        # Duress PIN appears resolved to UI/attacker, hides from /api/alerts/active, but volunteer request stays active
        duress_res = self.client.post(f'/api/alerts/{alert_id}/end', json={'pin': '9999'}, headers=victim_h)
        self.assertEqual(duress_res.status_code, 200)
        self.assertEqual(duress_res.get_json()['data']['status'], 'resolved')
        self.assertIsNone(self.client.get('/api/alerts/active', headers=victim_h).get_json()['data'])

        inbox_during_duress = self.client.get('/api/volunteers/requests', headers=vol_h).get_json()['data']
        self.assertEqual(len(inbox_during_duress), 1)

        # Normal PIN actually resolves alert and cancels open volunteer requests
        end_res = self.client.post(f'/api/alerts/{alert_id}/end', json={'pin': '1234'}, headers=victim_h)
        self.assertEqual(end_res.status_code, 200)
        self.assertIsNone(self.client.get('/api/alerts/active', headers=victim_h).get_json()['data'])

        conn = get_db()
        req_row = conn.execute("SELECT request_status FROM volunteer_requests WHERE alert_id = ?;", (alert_id,)).fetchone()
        conn.close()
        self.assertEqual(req_row['request_status'], 'cancelled_by_sos')

        inbox_after_end = self.client.get('/api/volunteers/requests', headers=vol_h).get_json()['data']
        self.assertEqual(inbox_after_end, [])

    # 10. Duplicate SOS activation deduplicated cleanly (no duplicate alerts or requests)
    def test_10_duplicate_sos_activation_is_deduplicated(self):
        _, victim_h = self._create_user('Victim10')
        self._create_approved_volunteer('VolDup', lat=12.9730, lng=77.5950, available=1)

        r1 = self._trigger_sos(victim_h, client_request_id='req-dup-10')
        r2 = self._trigger_sos(victim_h, client_request_id='req-dup-10')
        self.assertEqual(r1.status_code, 201)
        self.assertEqual(r2.status_code, 200)
        d1, d2 = r1.get_json()['data'], r2.get_json()['data']
        self.assertEqual(d1['id'], d2['id'])
        self.assertTrue(d2.get('deduplicated'))

        conn = get_db()
        req_count = conn.execute("SELECT COUNT(*) AS c FROM volunteer_requests WHERE alert_id = ?;", (d1['id'],)).fetchone()['c']
        conn.close()
        self.assertEqual(req_count, 1)

    # 11. Web Push failure recorded honestly as push_failed; request still queued in inbox; SOS returns 201
    def test_11_push_delivery_failure_is_recorded_honestly_and_does_not_fail_sos(self):
        _, victim_h = self._create_user('Victim11')
        vol_uid, _, vol_h = self._create_approved_volunteer('VolPushFail', lat=12.9730, lng=77.5950, available=1)
        self._add_push_subscription(vol_uid, 'https://push.example.test/sub/broken')

        with patch('services.volunteer_dispatch.send_single_push', return_value=(False, 'WebPush 410 Gone')):
            res = self._trigger_sos(victim_h, client_request_id='req-sc11')
            self.assertEqual(res.status_code, 201)
            alert_id = res.get_json()['data']['id']

        st = self.client.get(f'/api/alerts/{alert_id}/status', headers=victim_h).get_json()['data']
        self.assertEqual(st['volunteer_search_status'], 'notification_delivery_failed')
        self.assertEqual(st['requests_counts']['push_failed'], 1)

        inbox = self.client.get('/api/volunteers/requests', headers=vol_h).get_json()['data']
        self.assertEqual(len(inbox), 1)
        self.assertEqual(inbox[0]['notification_status'], 'push_failed')

    # 12. Dispatch exception resilience: SOS alert still created cleanly
    def test_12_dispatch_backend_exception_resilience_does_not_fail_sos(self):
        _, victim_h = self._create_user('Victim12')
        with patch('services.volunteer_dispatch.dispatch_volunteer_requests_for_alert', side_effect=RuntimeError('Simulated dispatch outage')):
            res = self._trigger_sos(victim_h, client_request_id='req-sc12')
            self.assertEqual(res.status_code, 201)
            data = res.get_json()['data']
            self.assertEqual(data['status'], 'active')
            self.assertEqual(data['volunteer_dispatch']['search_status'], 'dispatch_error')

    # 13. Simultaneous accept race condition -> first succeeds (200), second returns 409 Conflict
    def test_13_simultaneous_accept_race_condition_returns_409_for_second_volunteer(self):
        _, victim_h = self._create_user('Victim13')
        _, _, v1_h = self._create_approved_volunteer('VolRace1', lat=12.9730, lng=77.5950, available=1)
        _, _, v2_h = self._create_approved_volunteer('VolRace2', lat=12.9740, lng=77.5955, available=1)

        alert_id = self._trigger_sos(victim_h, client_request_id='req-sc13').get_json()['data']['id']
        r1 = self.client.get('/api/volunteers/requests', headers=v1_h).get_json()['data'][0]['request_id']
        r2 = self.client.get('/api/volunteers/requests', headers=v2_h).get_json()['data'][0]['request_id']

        res1 = self.client.post(f'/api/volunteer-requests/{r1}/respond', json={'status': 'coming'}, headers=v1_h)
        res2 = self.client.post(f'/api/volunteer-requests/{r2}/respond', json={'status': 'coming'}, headers=v2_h)
        self.assertEqual(res1.status_code, 200)
        self.assertEqual(res2.status_code, 409)
        self.assertIn('already accepted', res2.get_json()['error'].lower())

        st = self.client.get(f'/api/alerts/{alert_id}/status', headers=victim_h).get_json()['data']
        self.assertEqual(st['volunteers_coming'], 1)

    # 14. SOS location permission denied -> graceful location_unavailable, then delayed GPS recovers dispatch
    def test_14_sos_location_permission_denied_graceful_degradation_and_delayed_gps_recovery(self):
        _, victim_h = self._create_user('Victim14')
        _, _, vol_h = self._create_approved_volunteer('VolLateGPS', lat=12.9730, lng=77.5950, available=1)

        res = self._trigger_sos(victim_h, lat=None, lng=None, location_available=False, client_request_id='req-sc14')
        self.assertEqual(res.status_code, 201)
        data = res.get_json()['data']
        alert_id = data['id']
        self.assertFalse(data['location_available'])
        self.assertEqual(data['volunteer_dispatch']['search_status'], 'location_unavailable')

        st_before = self.client.get(f'/api/alerts/{alert_id}/status', headers=victim_h).get_json()['data']
        self.assertEqual(st_before['volunteer_search_status'], 'location_unavailable')

        # Now victim grants GPS and sends live location update
        loc_res = self.client.post(
            f'/api/alerts/{alert_id}/location',
            json={'lat': self.victim_lat, 'lng': self.victim_lng, 'accuracy': 12},
            headers=victim_h,
        )
        self.assertEqual(loc_res.status_code, 200)
        loc_data = loc_res.get_json()['data']
        self.assertEqual(loc_data['volunteer_dispatch']['requests_created'], 1)

        inbox = self.client.get('/api/volunteers/requests', headers=vol_h).get_json()['data']
        self.assertEqual(len(inbox), 1)
        self.assertEqual(inbox[0]['alert_id'], alert_id)

    # 15. Stale volunteer location (> 120 mins old) skipped
    def test_15_stale_volunteer_location_is_skipped(self):
        _, victim_h = self._create_user('Victim15')
        _, _, stale_h = self._create_approved_volunteer('VolStale', lat=12.9730, lng=77.5950, available=1, loc_minutes_ago=180)

        res = self._trigger_sos(victim_h, client_request_id='req-sc15')
        self.assertEqual(res.status_code, 201)
        self.assertEqual(res.get_json()['data']['volunteer_dispatch']['search_status'], 'no_volunteers_eligible')

        inbox = self.client.get('/api/volunteers/requests', headers=stale_h).get_json()
        self.assertFalse(inbox['location_fresh'])
        self.assertEqual(inbox['data'], [])


if __name__ == '__main__':
    unittest.main()
