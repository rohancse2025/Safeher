# backend/test_safe_routes_reports.py – Comprehensive tests for Safe Route & Community Safety Reporting
import datetime
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

# Use an isolated temporary SQLite database for test purity
_tmp_db = tempfile.NamedTemporaryFile(prefix='safeher_sr_test_', suffix='.db', delete=False)
_tmp_db.close()
os.environ['DATABASE_PATH'] = _tmp_db.name
os.environ['TESTING'] = 'true'
os.environ['DISABLE_SCHEDULER'] = '1'
os.environ['ADMIN_REVIEWERS'] = 'Admin:safeher-admin-secret-key-123'

from app import app
from db import get_db, init_db
import jwt
from routes.auth import SECRET_KEY


class TestSafeRouteAndReports(unittest.TestCase):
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
        conn = get_db()
        c = conn.cursor()
        c.execute("DELETE FROM safety_report_moderations;")
        c.execute("DELETE FROM safety_report_votes;")
        c.execute("DELETE FROM safety_reports;")
        c.execute("DELETE FROM users WHERE phone IN ('9111111101', '9111111102', '9111111103', '9111111104');")

        self.user_headers = []
        for idx, phone in enumerate(('9111111101', '9111111102', '9111111103', '9111111104'), start=1):
            c.execute(
                "INSERT INTO users (name, phone, email, password_hash) VALUES (?, ?, ?, 'pw');",
                (f"TestUser{idx}", phone, f"u{idx}@example.org")
            )
            uid = c.lastrowid
            tok = jwt.encode({"user_id": uid}, SECRET_KEY, algorithm="HS256")
            self.user_headers.append({"Authorization": f"Bearer {tok}", "Content-Type": "application/json"})
        conn.commit()
        conn.close()

        self.client = app.test_client()
        self.admin_headers = {"X-Admin-Key": "safeher-admin-secret-key-123", "Content-Type": "application/json"}

    def test_01_empty_insights_and_zero_reports_disclaimer(self):
        res = self.client.get('/api/safety-reports/insights?lat=12.9716&lng=77.5946&radius_km=3')
        self.assertEqual(res.status_code, 200)
        body = res.get_json()
        self.assertTrue(body['ok'])
        self.assertEqual(body['data']['active_count'], 0)
        self.assertTrue(body['data']['insufficient_data'])
        self.assertIn('does not mean the area is confirmed safe', body['data']['notice'])

    def test_02_pii_rejection_and_privacy_preserving_submission(self):
        # Reject phone numbers / emails / links
        bad_res = self.client.post('/api/safety-reports', headers=self.user_headers[0], json={
            "lat": 12.9716, "lng": 77.5946, "area_name": "MG Road",
            "category": "verbal_harassment", "description": "Call 9876543210 or mail foo@bar.com"
        })
        self.assertEqual(bad_res.status_code, 400)
        self.assertFalse(bad_res.get_json()['ok'])

        # Valid approximate anonymous submission
        exact_lat, exact_lng = 12.971612, 77.594612
        ok_res = self.client.post('/api/safety-reports', headers=self.user_headers[0], json={
            "lat": exact_lat, "lng": exact_lng,
            "area_name": "MG Road Metro Entrance",
            "category": "poor_lighting",
            "severity": 4,
            "location_precision": "approximate",
            "supporting_context": ["poor_lighting", "low_foot_traffic"],
            "description": "Streetlights dark near metro exit gate",
            "is_anonymous": True,
            "time_of_day": "night"
        })
        self.assertEqual(ok_res.status_code, 201)
        rep = ok_res.get_json()['data']
        self.assertEqual(rep['category'], 'poor_lighting')
        self.assertEqual(rep['ttl_days'], 60)
        self.assertEqual(rep['verification_status'], 'unverified')
        self.assertEqual(rep['location_precision'], 'approximate')
        self.assertNotIn('user_id', rep)
        self.assertNotIn('reporter_hash', rep)
        # Approximate fuzzing shifts pinpoint coords inside the ~150m grid cell
        self.assertNotEqual(rep['lat'], round(exact_lat, 5))

    def test_03_duplicate_clustering_corroboration_and_rate_limit(self):
        # First submission by user 1
        r1 = self.client.post('/api/safety-reports', headers=self.user_headers[0], json={
            "lat": 12.9750, "lng": 77.5980,
            "area_name": "Cubbon Park Gate 2",
            "category": "unwanted_following",
            "severity": 5,
            "description": "Isolated stretch near park gate"
        })
        self.assertEqual(r1.status_code, 201)
        rid = r1.get_json()['data']['id']

        # Same user cannot resubmit same spot immediately (either rate limit 429 or dup 409)
        r_self = self.client.post('/api/safety-reports', headers=self.user_headers[0], json={
            "lat": 12.9751, "lng": 77.5981,
            "area_name": "Cubbon Park Gate 2",
            "category": "unwanted_following"
        })
        self.assertIn(r_self.status_code, (409, 429))

        # Second distinct user reporting nearby within 150m corroborates instead of duplicate pin
        r2 = self.client.post('/api/safety-reports', headers=self.user_headers[1], json={
            "lat": 12.9751, "lng": 77.5981,
            "area_name": "Cubbon Park Gate 2",
            "category": "unwanted_following",
            "description": "Experienced similar issue here"
        })
        self.assertEqual(r2.status_code, 200)
        body2 = r2.get_json()
        self.assertTrue(body2.get('deduplicated'))
        self.assertTrue(body2.get('corroborated'))
        self.assertEqual(body2['data']['id'], rid)
        self.assertEqual(body2['data']['confirmations'], 2)
        self.assertEqual(body2['data']['verification_status'], 'corroborated')

        # User 2 cannot confirm again (409) and User 1 cannot self-confirm (403)
        c_self = self.client.post(f'/api/safety-reports/{rid}/confirm', headers=self.user_headers[0])
        self.assertEqual(c_self.status_code, 403)
        c_dup = self.client.post(f'/api/safety-reports/{rid}/confirm', headers=self.user_headers[1])
        self.assertEqual(c_dup.status_code, 409)

        # User 3 can corroborate independently
        c_ok = self.client.post(f'/api/safety-reports/{rid}/confirm', headers=self.user_headers[2])
        self.assertEqual(c_ok.status_code, 200)
        self.assertEqual(c_ok.get_json()['data']['confirmations'], 3)

    def test_04_flagging_and_expiry_lifecycle(self):
        r1 = self.client.post('/api/safety-reports', headers=self.user_headers[0], json={
            "lat": 12.9800, "lng": 77.6000,
            "area_name": "Indiranagar Side Lane",
            "category": "suspicious_activity",
            "severity": 3
        })
        self.assertEqual(r1.status_code, 201)
        rid = r1.get_json()['data']['id']

        # Three distinct users flagging marks report 'disputed'
        for idx, hdr in enumerate(self.user_headers[:3]):
            fl = self.client.post(f'/api/safety-reports/{rid}/flag', headers=hdr, json={"reason": "resolved"})
            self.assertEqual(fl.status_code, 200)
            if idx == 2:
                self.assertEqual(fl.get_json()['data']['verification_status'], 'disputed')

        # Simulate past expiration in DB and verify GET auto-expires it out of default active list
        conn = get_db()
        past_ts = (datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None) - datetime.timedelta(days=1)).strftime('%Y-%m-%d %H:%M:%S')
        conn.execute("UPDATE safety_reports SET expires_at = ? WHERE id = ?;", (past_ts, rid))
        conn.commit()
        conn.close()

        active_list = self.client.get('/api/safety-reports?lat=12.9800&lng=77.6000&radius_km=5').get_json()['data']
        self.assertFalse(any(x['id'] == rid for x in active_list))

        all_list = self.client.get('/api/safety-reports?lat=12.9800&lng=77.6000&radius_km=5&include_expired=1').get_json()['data']
        matched = [x for x in all_list if x['id'] == rid]
        self.assertEqual(len(matched), 1)
        self.assertEqual(matched[0]['status'], 'expired')

    def test_05_explainable_route_comparison_and_segment_proximity(self):
        # Create an active report right along Route A's segment (between [12.970, 77.590] and [12.970, 77.600])
        rep = self.client.post('/api/safety-reports', headers=self.user_headers[0], json={
            "lat": 12.9700, "lng": 77.5950,
            "area_name": "Dark Underpass",
            "category": "poor_lighting",
            "severity": 5,
            "location_precision": "intersection",
            "time_of_day": "night"
        })
        self.assertEqual(rep.status_code, 201)

        # Route 0 runs directly past [12.9700, 77.5950]; Route 1 detours ~700m north via 12.9770
        score_res = self.client.post('/api/safe-routes/score', headers=self.user_headers[0], json={
            "time_mode": "night",
            "routes": [
                {
                    "profile": "foot",
                    "distance_m": 1100,
                    "duration_s": 820,
                    "points": [[12.9700, 77.5900], [12.9700, 77.6000]],
                    "road_stats": {"named_pct": 30, "unnamed_pct": 70, "has_ref_roads": False},
                    "nearby_havens_count": 0,
                    "havens_source": "overpass",
                    "osm_coverage": {"lit_mapped_pct": 0, "lit_yes_count": 0, "lit_no_count": 0, "sidewalk_mapped_pct": 0}
                },
                {
                    "profile": "driving",
                    "distance_m": 1500,
                    "duration_s": 1120,
                    "points": [[12.9700, 77.5900], [12.9770, 77.5900], [12.9770, 77.6000], [12.9700, 77.6000]],
                    "road_stats": {"named_pct": 95, "unnamed_pct": 5, "has_ref_roads": True},
                    "nearby_havens_count": 4,
                    "havens_source": "overpass",
                    "osm_coverage": {"lit_mapped_pct": 40, "lit_yes_count": 12, "lit_no_count": 1, "sidewalk_mapped_pct": 35}
                }
            ]
        })
        self.assertEqual(score_res.status_code, 200)
        body = score_res.get_json()
        self.assertTrue(body['ok'])
        routes = body['data']
        self.assertEqual(len(routes), 2)

        # Route 1 (main road + 4 public places + 0 reports) should rank ahead of Route 0 (dark unlit report on corridor)
        self.assertEqual(routes[0]['index'], 1)
        self.assertEqual(routes[0]['hazards_count'], 0)
        self.assertEqual(routes[0]['data_coverage'], 'High')
        self.assertIn('Passes More Mapped Public Places', routes[0]['comparison_tags'])
        self.assertIn('Fewer Recent Reports Nearby', routes[0]['comparison_tags'])

        self.assertEqual(routes[1]['index'], 0)
        self.assertEqual(routes[1]['hazards_count'], 1)
        self.assertTrue(routes[1]['missing_data'])
        self.assertTrue(any('lighting' in m.lower() for m in routes[1]['missing_data']))

    def test_06_admin_moderation_audit_and_legacy_db_compatibility(self):
        # Insert a legacy row missing new fields and make sure init_db/list handle it gracefully
        conn = get_db()
        conn.execute(
            "INSERT INTO safety_reports (lat, lng, area_name, category, severity) VALUES (12.965, 77.585, 'Legacy Spot', 'harassment', 4);"
        )
        conn.commit()
        conn.close()
        init_db()

        list_res = self.client.get('/api/admin/safety-reports?status=needs_review', headers=self.admin_headers)
        self.assertEqual(list_res.status_code, 200)
        items = list_res.get_json()['data']
        self.assertTrue(len(items) >= 1)
        target_id = items[0]['id']

        mod_res = self.client.post(f'/api/admin/safety-reports/{target_id}/moderate', headers=self.admin_headers, json={
            "action": "verify_concern",
            "note": "Checked against local patrol advisory"
        })
        self.assertEqual(mod_res.status_code, 200)
        self.assertEqual(mod_res.get_json()['data']['verification_status'], 'reviewed')

        conn = get_db()
        audit_cnt = conn.execute("SELECT COUNT(*) FROM safety_report_moderations WHERE report_id = ?;", (target_id,)).fetchone()[0]
        conn.close()
        self.assertEqual(audit_cnt, 1)


if __name__ == '__main__':
    unittest.main()
