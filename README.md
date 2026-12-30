# SafeHer

A mobile-first women's safety Progressive Web App (PWA) built for emergency alerts, discreet triggers, live location sharing, safe route comparison, and nearby volunteer help.

## What It Does

- **SOS Alerts:** 1-tap Normal SOS (5s countdown), 3-tap Silent SOS (black stealth screen), and 5-tap Emergency SOS (loud siren + vibration).
- **Duress PIN:** Separate secondary PIN that hides the active SOS screen locally while keeping backend alerts and volunteer requests running.
- **Live Tracking (`track.html`):** Shareable tracking link for emergency contacts with live map updates, incident timeline, ambient audio uplink, and 1-tap status responses.
- **Volunteer Network:** 5-step KYC verification flow, admin approval portal (`pages/admin.html`), nearby availability matching, masked location before acceptance, and a 4-digit arrival verification code.
- **Travel & Prevention Tools:** Explainable Safe Route comparison (OSRM + OpenStreetMap places + community safety reports), Escort Mode route monitoring, Safe Timer, Ride Safety, Nearby Places, Fake Call, and Help & Rights / FIR complaint helper.
- **Evidence Recorder:** Browser audio recording and encrypted chunk backup using Web Crypto and IndexedDB.

## Tech Stack

- **Frontend:** HTML, CSS, Vanilla JavaScript, Leaflet.js, Service Worker (`sw.js`)
- **Backend:** Python, Flask, Flask-CORS, PyJWT, Werkzeug, pywebpush
- **Database:** SQLite (`backend/db.py`)
- **APIs used:** OpenStreetMap (Nominatim, Overpass), OSRM routing, Gmail SMTP / Brevo, Green-API (WhatsApp), Web Push (VAPID)

## Setup & Running Locally

1. Install backend dependencies:
   ```bash
   pip install -r requirements.txt
   ```

2. Configure environment variables:
   - Copy `backend/.env.example` to `backend/.env` and update `SECRET_KEY`, email/WhatsApp settings, and `ADMIN_REVIEWERS` / `VAPID` keys as needed.

3. Start the server:
   ```bash
   python backend/app.py
   ```

4. Open in browser:
   - App: `http://localhost:5000`
   - Admin review portal: `http://localhost:5000/pages/admin.html`

## Running Tests

```bash
python -m unittest backend/tests/test_sos_volunteer_integration.py backend/tests/test_safe_routes_reports.py backend/tests/test_volunteer_matching.py backend/tests/test_volunteer_review.py backend/tests/test_volunteer_application.py -v
```

## Project Layout

- `index.html` - Main SPA screens and UI
- `track.html` - Public contact live tracking view
- `pages/` - Secondary pages (`admin.html`, `privacy.html`, `offline.html`)
- `docs/` - Project report (`SafeHerFinalreport.pdf`) and presentation slides (`SafeHer slides.pptx`)
- `js/` - Frontend modules (`sos.js`, `api.js`, `volunteer.js`, `safe_routes.js`, `escort.js`, etc.)
- `css/style.css` - Mobile-first styling
- `backend/` - Flask API server, SQLite database layer (`db.py`), `routes/`, `services/`, and `tests/`
