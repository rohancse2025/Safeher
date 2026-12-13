// js/safe_routes.js – Explainable Safe Route Comparison & Privacy-Preserving Community Reporting
SafeHer.safeRoutes = (function() {
  'use strict';

  var mapInstance = null;
  var userMarker = null;
  var havenLayer = null;
  var hazardLayer = null;
  var routeLayer = null;
  var pickPinMarker = null;

  var currentLat = 12.9716;
  var currentLng = 77.5946;
  var pickedLat = null;
  var pickedLng = null;

  var reportsCache = [];
  var insightsCache = null;
  var safeHavensCache = [];
  var havensSource = 'unavailable'; // 'overpass' | 'nominatim_fallback' | 'unavailable'
  var osmCoverageCache = null;

  var lastDestination = null;
  var lastRoutes = [];
  var selectedRouteIndex = 0;
  var selectedMode = 'routes';
  var feedFilter = 'active';
  var timeMode = (new Date().getHours() >= 19 || new Date().getHours() <= 5) ? 'night' : 'day';

  var OVERPASS_ENDPOINTS = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://lz4.overpass-api.de/api/interpreter'
  ];

  var CATEGORY_META = {
    verbal_harassment: {
      label: 'Verbal Harassment',
      color: '#DC2626',
      complaintType: 'street',
      ttlNote: 'Active for 30 days unless corroborated or reviewed.'
    },
    unwanted_following: {
      label: 'Unwanted Following / Stalking',
      color: '#B91C1C',
      complaintType: 'street',
      ttlNote: 'Active for 21 days to reflect recent situational risk.'
    },
    suspicious_activity: {
      label: 'Suspicious Activity / Loitering',
      color: '#E11D48',
      complaintType: 'street',
      ttlNote: 'Transient loitering concerns automatically expire after 14 days.'
    },
    poor_lighting: {
      label: 'Unsafe or Poorly Lit Location',
      color: '#D97706',
      complaintType: 'other',
      ttlNote: 'Infrastructure issues (dark/broken lights) stay active 60 days unless marked resolved.'
    },
    public_transport: {
      label: 'Public Transport Safety Concern',
      color: '#7C3AED',
      complaintType: 'street',
      ttlNote: 'Transit stop or auto/bus stand concerns stay active for 30 days.'
    },
    physical_harassment: {
      label: 'Physical Harassment',
      color: '#991B1B',
      complaintType: 'street',
      ttlNote: 'Severe incident alerts remain active for 45 days for corridor caution.'
    },
    other: {
      label: 'Other Safety Concern',
      color: '#EA580C',
      complaintType: 'other',
      ttlNote: 'General safety concerns automatically expire after 21 days.'
    },
    safe_hub: {
      label: 'Active / Well-Lit Public Spot',
      color: '#16A34A',
      complaintType: 'other',
      ttlNote: 'Community-noted active spots remain active for 90 days.'
    },
    // Legacy aliases for locally cached entries
    harassment: { label: 'Verbal Harassment', color: '#DC2626', complaintType: 'street', ttlNote: 'Active 30 days.' },
    stalking: { label: 'Unwanted Following / Stalking', color: '#B91C1C', complaintType: 'street', ttlNote: 'Active 21 days.' },
    isolated: { label: 'Unsafe or Poorly Lit Location', color: '#D97706', complaintType: 'other', ttlNote: 'Active 60 days.' },
    suspicious: { label: 'Suspicious Activity / Loitering', color: '#E11D48', complaintType: 'street', ttlNote: 'Active 14 days.' },
    unsafe_transport: { label: 'Public Transport Safety Concern', color: '#7C3AED', complaintType: 'street', ttlNote: 'Active 30 days.' }
  };

  var HAVEN_META = {
    police: { label: 'Police Station', color: '#1D4ED8' },
    hospital: { label: 'Hospital', color: '#059669' },
    clinic: { label: 'Medical Clinic', color: '#10B981' },
    pharmacy: { label: 'Pharmacy', color: '#0D9488' },
    fuel: { label: 'Fuel Station', color: '#0284C7' },
    atm: { label: 'Bank / ATM', color: '#4F46E5' }
  };

  function escapeHtml(str) {
    return SafeHer.escapeHtml ? SafeHer.escapeHtml(str) : String(str || '').replace(/[&<>"']/g, function(m) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m];
    });
  }

  function getBaseUrl() {
    if (window.SafeHerConfig && window.SafeHerConfig.API_BASE) {
      return window.SafeHerConfig.API_BASE.replace(/\/+$/, '');
    }
    return '';
  }

  function getAuthHeaders() {
    var headers = { 'Content-Type': 'application/json' };
    var token = (SafeHer.api && SafeHer.api.getToken) ? SafeHer.api.getToken() : null;
    if (token) headers['Authorization'] = 'Bearer ' + token;
    return headers;
  }

  function haversineMeters(lat1, lng1, lat2, lng2) {
    var R = 6371000;
    var dLat = (lat2 - lat1) * Math.PI / 180;
    var dLng = (lng2 - lng1) * Math.PI / 180;
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
            Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  // Exact minimum perpendicular point-to-polyline segment distance (meters)
  function pointToPolylineMeters(lat, lng, pts) {
    if (!pts || pts.length === 0) return Infinity;
    var cosLat = Math.cos(lat * Math.PI / 180);
    var mPerLat = 111320.0;
    var mPerLng = Math.max(1000.0, 111320.0 * cosLat);
    var projected = [];
    for (var i = 0; i < pts.length; i++) {
      projected.push([
        (pts[i][1] - lng) * mPerLng,
        (pts[i][0] - lat) * mPerLat
      ]);
    }
    if (projected.length === 1) {
      return Math.hypot(projected[0][0], projected[0][1]);
    }
    var minD2 = Infinity;
    for (var j = 0; j < projected.length - 1; j++) {
      var ax = projected[j][0], ay = projected[j][1];
      var bx = projected[j + 1][0], by = projected[j + 1][1];
      var dx = bx - ax, dy = by - ay;
      var len2 = dx * dx + dy * dy;
      var d2;
      if (len2 <= 1e-9) {
        d2 = ax * ax + ay * ay;
      } else {
        var t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2));
        var px = ax + t * dx, py = ay + t * dy;
        d2 = px * px + py * py;
      }
      if (d2 < minD2) minD2 = d2;
    }
    return Math.sqrt(minD2);
  }

  function loadLocalReports() {
    var saved = (SafeHer.storage && SafeHer.storage.get) ? SafeHer.storage.get('safety_reports') : null;
    if (!Array.isArray(saved)) return [];
    return saved.filter(function(r) {
      return r && String(r.id || '').indexOf('seed_') !== 0;
    });
  }

  function saveLocalReports(list) {
    if (SafeHer.storage && SafeHer.storage.set) {
      SafeHer.storage.set('safety_reports', list.slice(0, 60));
    }
  }

  // ─── Real OSM Public Places Query (Overpass + Nominatim fallback) ───
  function fetchSafeHavens(lat, lng, radiusM, callback) {
    var cacheKey = 'osm_havens_v2_' + lat.toFixed(2) + '_' + lng.toFixed(2);
    try {
      var cached = sessionStorage.getItem(cacheKey);
      if (cached) {
        var parsed = JSON.parse(cached);
        if (parsed && parsed.ts && (Date.now() - parsed.ts < 600000)) {
          safeHavensCache = parsed.items || [];
          havensSource = parsed.source || 'overpass';
          renderHavensOnMap();
          updateTelemetry();
          if (lastRoutes.length === 0) renderNearestSafeHavensPreview();
          if (callback) callback(safeHavensCache, havensSource);
          return;
        }
      }
    } catch (e) {}

    var q = '[out:json][timeout:10];(' +
      'node["amenity"~"police|hospital|clinic|pharmacy|fuel"](around:' + (radiusM || 2500) + ',' + lat + ',' + lng + ');' +
      'way["amenity"~"police|hospital"](around:' + (radiusM || 2500) + ',' + lat + ',' + lng + ');' +
      ');out center 45;';

    function finishHavens(items, src) {
      safeHavensCache = items || [];
      havensSource = src;
      if (items && items.length > 0) {
        try {
          sessionStorage.setItem(cacheKey, JSON.stringify({ ts: Date.now(), items: items, source: src }));
        } catch (e) {}
      }
      renderHavensOnMap();
      updateTelemetry();
      if (lastRoutes.length === 0) renderNearestSafeHavensPreview();
      if (callback) callback(safeHavensCache, havensSource);
    }

    function fetchHavensFromNominatim() {
      var d = 0.04;
      var viewbox = (lng - d) + ',' + (lat + d) + ',' + (lng + d) + ',' + (lat - d);
      var queries = [
        { q: 'police station', amenity: 'police' },
        { q: 'hospital', amenity: 'hospital' },
        { q: 'pharmacy', amenity: 'pharmacy' }
      ];
      Promise.all(queries.map(function(item) {
        var u = 'https://nominatim.openstreetmap.org/search?format=json&limit=5&bounded=1&viewbox=' +
          encodeURIComponent(viewbox) + '&q=' + encodeURIComponent(item.q);
        return fetch(u)
          .then(function(r) { return r.ok ? r.json() : []; })
          .then(function(list) {
            return (list || []).map(function(p) {
              return {
                id: 'nom_' + p.place_id,
                lat: parseFloat(p.lat),
                lng: parseFloat(p.lon),
                amenity: item.amenity,
                name: (p.display_name || item.amenity).split(',')[0].trim(),
                opening_hours: ''
              };
            });
          })
          .catch(function() { return null; });
      })).then(function(results) {
        var anyNetworkOk = results.some(function(r) { return r !== null; });
        var merged = [], seen = {};
        results.forEach(function(arr) {
          if (!arr) return;
          arr.forEach(function(h) {
            if (!isNaN(h.lat) && !isNaN(h.lng) && !seen[h.id]) {
              seen[h.id] = true;
              merged.push(h);
            }
          });
        });
        finishHavens(merged, anyNetworkOk ? 'nominatim_fallback' : 'unavailable');
      });
    }

    function tryEndpoint(idx) {
      if (idx >= OVERPASS_ENDPOINTS.length) {
        fetchHavensFromNominatim();
        return;
      }
      var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      var tId = ctrl ? setTimeout(function() { ctrl.abort(); }, 4200) : null;

      fetch(OVERPASS_ENDPOINTS[idx], {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'data=' + encodeURIComponent(q),
        signal: ctrl ? ctrl.signal : undefined
      })
      .then(function(res) {
        if (tId) clearTimeout(tId);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function(json) {
        var els = (json && json.elements) || [];
        var items = [];
        els.forEach(function(el) {
          var elat = el.lat || (el.center && el.center.lat);
          var elng = el.lon || (el.center && el.center.lon);
          if (!elat || !elng) return;
          var tags = el.tags || {};
          var am = tags.amenity || 'police';
          items.push({
            id: el.id,
            lat: elat,
            lng: elng,
            amenity: am,
            name: tags.name || ((HAVEN_META[am] && HAVEN_META[am].label) || 'Public Place'),
            opening_hours: tags.opening_hours || ''
          });
        });
        finishHavens(items, 'overpass');
      })
      .catch(function() {
        if (tId) clearTimeout(tId);
        tryEndpoint(idx + 1);
      });
    }

    tryEndpoint(0);
  }

  // Honest Overpass check for real OSM lighting & sidewalk tag coverage along corridor bbox
  function fetchCorridorOsmCoverage(originLat, originLng, destLat, destLng, callback) {
    var south = Math.min(originLat, destLat) - 0.005;
    var north = Math.max(originLat, destLat) + 0.005;
    var west = Math.min(originLng, destLng) - 0.005;
    var east = Math.max(originLng, destLng) + 0.005;
    var distM = haversineMeters(originLat, originLng, destLat, destLng);

    // Skip heavy Overpass highway query on very long routes (> 8 km) to avoid rate limits
    if (distM > 8000) {
      osmCoverageCache = { lit_mapped_pct: null, lit_yes_count: 0, lit_no_count: 0, sidewalk_mapped_pct: null, source: 'skipped_long_route' };
      if (callback) callback(osmCoverageCache);
      return;
    }

    var cacheKey = 'osm_cov_' + south.toFixed(2) + '_' + west.toFixed(2) + '_' + north.toFixed(2) + '_' + east.toFixed(2);
    try {
      var cached = sessionStorage.getItem(cacheKey);
      if (cached) {
        var parsed = JSON.parse(cached);
        if (parsed && parsed.ts && (Date.now() - parsed.ts < 600000)) {
          osmCoverageCache = parsed.cov;
          if (callback) callback(osmCoverageCache);
          return;
        }
      }
    } catch (e) {}

    var q = '[out:json][timeout:6];way["highway"~"primary|secondary|tertiary|residential|footway|pedestrian|living_street|unclassified|service"](' +
      south.toFixed(5) + ',' + west.toFixed(5) + ',' + north.toFixed(5) + ',' + east.toFixed(5) + ');out tags 180;';

    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var tId = ctrl ? setTimeout(function() { ctrl.abort(); }, 3500) : null;

    fetch(OVERPASS_ENDPOINTS[0], {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'data=' + encodeURIComponent(q),
      signal: ctrl ? ctrl.signal : undefined
    })
    .then(function(r) {
      if (tId) clearTimeout(tId);
      if (!r.ok) throw new Error('Overpass HTTP ' + r.status);
      return r.json();
    })
    .then(function(json) {
      var els = (json && json.elements) || [];
      if (els.length === 0) {
        osmCoverageCache = { lit_mapped_pct: null, lit_yes_count: 0, lit_no_count: 0, sidewalk_mapped_pct: null, source: 'empty' };
      } else {
        var litTagged = 0, litYes = 0, litNo = 0, sidewalkTagged = 0;
        els.forEach(function(w) {
          var t = w.tags || {};
          if (t.lit) {
            litTagged++;
            if (t.lit === 'yes') litYes++;
            else if (t.lit === 'no') litNo++;
          }
          if (t.sidewalk && t.sidewalk !== 'no' && t.sidewalk !== 'none') {
            sidewalkTagged++;
          }
        });
        osmCoverageCache = {
          total_ways: els.length,
          lit_mapped_pct: Math.round((litTagged / els.length) * 100),
          lit_yes_count: litYes,
          lit_no_count: litNo,
          sidewalk_mapped_pct: Math.round((sidewalkTagged / els.length) * 100),
          source: 'overpass'
        };
      }
      try {
        sessionStorage.setItem(cacheKey, JSON.stringify({ ts: Date.now(), cov: osmCoverageCache }));
      } catch (e) {}
      if (callback) callback(osmCoverageCache);
    })
    .catch(function() {
      if (tId) clearTimeout(tId);
      osmCoverageCache = { lit_mapped_pct: null, lit_yes_count: 0, lit_no_count: 0, sidewalk_mapped_pct: null, source: 'unavailable' };
      if (callback) callback(osmCoverageCache);
    });
  }

  // ─── Reports & Insights Fetching ───────────────────────────────
  function fetchReports(callback) {
    var base = getBaseUrl();
    if (!base || !navigator.onLine) {
      reportsCache = loadLocalReports();
      renderHazardsOnMap();
      renderReportsList();
      updateTelemetry();
      renderInsightsCard();
      if (callback) callback(reportsCache);
      return;
    }

    var incExp = (feedFilter === 'all') ? '1' : '0';
    var verQ = (feedFilter === 'verified') ? '&verification=verified_or_corroborated' : '';

    Promise.all([
      fetch(base + '/api/safety-reports?lat=' + encodeURIComponent(currentLat) +
        '&lng=' + encodeURIComponent(currentLng) + '&radius_km=20&include_expired=' + incExp + verQ)
        .then(function(r) { return r.json(); }).catch(function() { return null; }),
      fetch(base + '/api/safety-reports/insights?lat=' + encodeURIComponent(currentLat) +
        '&lng=' + encodeURIComponent(currentLng) + '&radius_km=3')
        .then(function(r) { return r.json(); }).catch(function() { return null; })
    ]).then(function(results) {
      var repRes = results[0];
      var insRes = results[1];

      if (repRes && repRes.ok && Array.isArray(repRes.data)) {
        reportsCache = repRes.data;
        saveLocalReports(reportsCache);
      } else {
        reportsCache = loadLocalReports();
      }
      if (insRes && insRes.ok && insRes.data) {
        insightsCache = insRes.data;
      }

      renderHazardsOnMap();
      renderReportsList();
      updateTelemetry();
      renderInsightsCard();
      if (callback) callback(reportsCache);
    });
  }

  function updateTelemetry() {
    var activeWithin3km = reportsCache.filter(function(r) {
      return r.status !== 'expired' && r.category !== 'safe_hub' &&
        haversineMeters(currentLat, currentLng, r.lat, r.lng) <= 3000;
    });
    var reviewedOrCorroborated = activeWithin3km.filter(function(r) {
      return r.verification_status === 'reviewed' || r.verification_status === 'corroborated';
    }).length;

    var gradeEl = document.getElementById('sr-stat-grade');
    var havensEl = document.getElementById('sr-stat-havens');
    var repEl = document.getElementById('sr-stat-reports');
    var tabBadge = document.getElementById('sr-reports-tab-badge');
    var noticeEl = document.getElementById('sr-context-notice');
    var homeBadge = document.getElementById('home-area-safety-badge');

    if (havensEl) {
      havensEl.textContent = havensSource === 'unavailable' ? 'N/A' : String(safeHavensCache.length);
    }
    if (repEl) {
      repEl.textContent = String(activeWithin3km.length);
    }
    if (tabBadge) {
      tabBadge.textContent = activeWithin3km.length > 0 ? ('(' + activeWithin3km.length + ')') : '';
    }

    var contextLabel = 'Limited Data';
    var contextColor = '#475569';
    if (activeWithin3km.length === 0) {
      contextLabel = 'No Reports Yet';
      contextColor = '#475569';
    } else if (reviewedOrCorroborated > 0) {
      contextLabel = 'Alerts Present';
      contextColor = '#B91C1C';
    } else {
      contextLabel = 'Unverified Data';
      contextColor = '#D97706';
    }

    if (gradeEl) {
      gradeEl.textContent = contextLabel;
      gradeEl.style.color = contextColor;
    }

    if (noticeEl) {
      if (activeWithin3km.length === 0) {
        noticeEl.innerHTML = '<strong>No recent community reports within 3 km.</strong> Lack of reports does not mean an area is confirmed safe — check road details and mapped public places when planning a route.';
      } else {
        noticeEl.innerHTML = 'Showing <strong>' + activeWithin3km.length + ' active report(s)</strong> within 3 km (' +
          reviewedOrCorroborated + ' reviewed/corroborated). Older alerts age out automatically based on category.';
      }
    }

    if (homeBadge) {
      if (activeWithin3km.length === 0) {
        homeBadge.textContent = '0 Reports • Limited Data';
        homeBadge.style.background = '#F1F5F9';
        homeBadge.style.color = '#334155';
      } else {
        homeBadge.textContent = activeWithin3km.length + ' Active Report' + (activeWithin3km.length === 1 ? '' : 's');
        homeBadge.style.background = reviewedOrCorroborated > 0 ? '#FEE2E2' : '#FEF3C7';
        homeBadge.style.color = reviewedOrCorroborated > 0 ? '#991B1B' : '#92400E';
      }
    }
  }

  function renderInsightsCard() {
    var el = document.getElementById('sr-insights-card');
    if (!el) return;

    if (!insightsCache) {
      var activeLocal = reportsCache.filter(function(r) {
        return r.status !== 'expired' && haversineMeters(currentLat, currentLng, r.lat, r.lng) <= 3000;
      });
      if (activeLocal.length === 0) {
        el.innerHTML =
          '<div style="background:#FFFFFF;border:1px solid var(--border-color);border-radius:12px;padding:12px;">' +
            '<div style="font-size:12px;font-weight:700;color:var(--text-dark);margin-bottom:4px;">Community Safety Context (3 km)</div>' +
            '<p style="font-size:11px;color:#475569;margin:0;line-height:1.45;">No recent community reports available here. This does not mean the area is confirmed safe.</p>' +
          '</div>';
      }
      return;
    }

    var ins = insightsCache;
    var catsHtml = '';
    if (ins.top_categories && ins.top_categories.length > 0) {
      catsHtml = '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px;">' +
        ins.top_categories.map(function(c) {
          return '<span style="font-size:10px;background:#F3F4F6;color:#1F2937;padding:3px 8px;border-radius:10px;font-weight:600;">' +
            escapeHtml(c.label) + ': ' + c.count + '</span>';
        }).join('') +
      '</div>';
    }

    var expNote = ins.expired_recent_count > 0
      ? ('<div style="font-size:10px;color:#6B7280;margin-top:6px;">' + ins.expired_recent_count + ' older report(s) expired automatically out of active routing.</div>')
      : '';

    el.innerHTML =
      '<div style="background:#FFFFFF;border:1px solid var(--border-color);border-radius:12px;padding:12px;">' +
        '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:4px;">' +
          '<span style="font-size:12px;font-weight:700;color:var(--text-dark);">Community Insights (3 km Radius)</span>' +
          '<span style="font-size:10px;font-weight:700;padding:2px 7px;border-radius:10px;background:' +
            (ins.insufficient_data ? '#F1F5F9' : '#FFF1F2') + ';color:' + (ins.insufficient_data ? '#475569' : '#9E1B32') + ';">' +
            (ins.insufficient_data ? 'Low Sample' : (ins.active_count + ' Active')) +
          '</span>' +
        '</div>' +
        '<p style="font-size:11px;color:#374151;margin:0;line-height:1.45;">' + escapeHtml(ins.notice) + '</p>' +
        (!ins.insufficient_data ? ('<p style="font-size:11px;color:#4B5563;margin:5px 0 0;"><strong>Recent change:</strong> ' + escapeHtml(ins.trend_summary) + '</p>') : '') +
        catsHtml +
        expNote +
      '</div>';
  }

  // ─── Map Initialization & Layers ───────────────────────────────
  function initMap() {
    var el = document.getElementById('safe-routes-map');
    if (!el || typeof L === 'undefined') return;

    if (!mapInstance) {
      mapInstance = L.map('safe-routes-map', {
        center: [currentLat, currentLng],
        zoom: 15,
        zoomControl: true,
        attributionControl: false
      });

      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19
      }).addTo(mapInstance);

      havenLayer = L.layerGroup().addTo(mapInstance);
      hazardLayer = L.layerGroup().addTo(mapInstance);
      routeLayer = L.layerGroup().addTo(mapInstance);

      userMarker = L.circleMarker([currentLat, currentLng], {
        radius: 8,
        color: '#FFFFFF',
        weight: 2.5,
        fillColor: '#2563EB',
        fillOpacity: 1
      }).addTo(mapInstance).bindPopup('<b>Your Location</b>');

      mapInstance.on('click', function(ev) {
        pickedLat = ev.latlng.lat;
        pickedLng = ev.latlng.lng;
        updatePickedPin();
        reverseGeocodeSpot(pickedLat, pickedLng);
        if (selectedMode !== 'report') {
          switchTab('report');
          if (SafeHer.toast) SafeHer.toast('Spot pinned on map. Select category & submit report.');
        }
      });
    } else {
      mapInstance.setView([currentLat, currentLng]);
      if (userMarker) userMarker.setLatLng([currentLat, currentLng]);
      setTimeout(function() { mapInstance.invalidateSize(); }, 150);
    }
  }

  function reverseGeocodeSpot(lat, lng) {
    var coordText = document.getElementById('sr-picked-coords');
    var areaInput = document.getElementById('sr-report-area');
    if (coordText) {
      coordText.textContent = 'Detecting street name around ' + lat.toFixed(4) + ', ' + lng.toFixed(4) + '...';
    }
    fetch('https://nominatim.openstreetmap.org/reverse?format=json&lat=' + lat + '&lon=' + lng + '&zoom=17')
      .then(function(r) { return r.json(); })
      .then(function(data) {
        var addr = (data && data.address) || {};
        var street = addr.road || addr.pedestrian || addr.suburb || addr.neighbourhood || '';
        var area = addr.suburb || addr.city_district || addr.town || addr.city || '';
        var label = [street, area].filter(Boolean).join(', ') || (data && data.display_name ? data.display_name.split(',').slice(0, 2).join(', ') : '');
        if (areaInput && label) areaInput.value = label;
        if (coordText) coordText.textContent = (label ? (label + ' • ') : '') + 'GPS ready (public pin quantized by precision setting)';
      })
      .catch(function() {
        if (coordText) coordText.textContent = 'Location selected (' + lat.toFixed(4) + ', ' + lng.toFixed(4) + ')';
      });
  }

  function updatePickedPin() {
    if (!mapInstance || pickedLat === null || pickedLng === null) return;
    if (pickPinMarker) {
      pickPinMarker.setLatLng([pickedLat, pickedLng]);
    } else {
      pickPinMarker = L.marker([pickedLat, pickedLng]).addTo(mapInstance);
    }
    pickPinMarker.bindPopup('<b>Selected Spot for Report</b>').openPopup();
  }

  function useCurrentLocationForReport() {
    pickedLat = currentLat;
    pickedLng = currentLng;
    updatePickedPin();
    reverseGeocodeSpot(pickedLat, pickedLng);
    if (mapInstance) mapInstance.setView([pickedLat, pickedLng], 16);
  }

  function renderHavensOnMap() {
    if (!havenLayer || typeof L === 'undefined') return;
    havenLayer.clearLayers();

    safeHavensCache.forEach(function(h) {
      var meta = HAVEN_META[h.amenity] || HAVEN_META.police;
      var marker = L.circleMarker([h.lat, h.lng], {
        radius: 5.5,
        color: '#FFFFFF',
        weight: 1.5,
        fillColor: meta.color,
        fillOpacity: 0.9
      }).addTo(havenLayer);

      var dist = Math.round(haversineMeters(currentLat, currentLng, h.lat, h.lng));
      marker.bindPopup(
        '<div style="font-family:inherit;min-width:155px;">' +
          '<div style="font-size:10px;font-weight:800;color:' + meta.color + ';">OSM: ' + escapeHtml(meta.label.toUpperCase()) + '</div>' +
          '<div style="font-size:12px;font-weight:700;color:#111827;margin-top:2px;">' + escapeHtml(h.name) + '</div>' +
          '<div style="font-size:11px;color:#4B5563;margin-top:2px;">~' + dist + 'm away' +
            (h.opening_hours ? (' • Hours: ' + escapeHtml(h.opening_hours)) : ' • Hours not listed in OSM') +
          '</div>' +
        '</div>'
      );
    });
  }

  function formatVerificationBadge(vs, status) {
    if (status === 'expired') return { text: 'Expired', bg: '#F3F4F6', color: '#4B5563' };
    if (vs === 'reviewed') return { text: 'Reviewed Concern', bg: '#DCFCE7', color: '#166534' };
    if (vs === 'corroborated') return { text: 'Corroborated', bg: '#FEF3C7', color: '#92400E' };
    if (vs === 'disputed') return { text: 'Disputed / Flagged', bg: '#E5E7EB', color: '#374151' };
    return { text: 'Unverified Report', bg: '#FFF7ED', color: '#9A3412' };
  }

  function renderHazardsOnMap() {
    if (!hazardLayer || typeof L === 'undefined') return;
    hazardLayer.clearLayers();

    reportsCache.forEach(function(rep) {
      var meta = CATEGORY_META[rep.category] || CATEGORY_META.other;
      var isExpired = (rep.status === 'expired');
      var isVerified = (rep.verification_status === 'reviewed' || rep.verification_status === 'corroborated');
      var isDisputed = (rep.verification_status === 'disputed');

      // Show approximate-zone radius (~155m) visually so users understand precision
      var radius = rep.location_precision === 'intersection' ? 75 : 155;
      var color = isExpired || isDisputed ? '#6B7280' : meta.color;

      var circle = L.circle([rep.lat, rep.lng], {
        radius: radius,
        color: color,
        weight: isVerified ? 2 : 1.5,
        dashArray: (isVerified && !isExpired) ? null : '5, 5',
        fillColor: color,
        fillOpacity: isExpired ? 0.08 : (isVerified ? 0.24 : 0.14)
      }).addTo(hazardLayer);

      var badge = formatVerificationBadge(rep.verification_status, rep.status);
      var precNote = rep.location_precision === 'intersection' ? 'Street intersection' : 'Approx. ~150m privacy zone';

      var actionsHtml = isExpired ? '' : (
        '<div style="display:flex;gap:4px;margin-top:6px;">' +
          '<button type="button" onclick="SafeHer.safeRoutes.confirmReport(\'' + escapeHtml(String(rep.id)) + '\')" style="flex:1;padding:5px 6px;border:none;border-radius:6px;background:#111827;color:#FFFFFF;font-size:10px;font-weight:700;cursor:pointer;">👍 Confirm (' + (rep.confirmations || 1) + ')</button>' +
          '<button type="button" onclick="SafeHer.safeRoutes.flagReport(\'' + escapeHtml(String(rep.id)) + '\',\'outdated\')" style="flex:1;padding:5px 6px;border:1px solid #D1D5DB;border-radius:6px;background:#F9FAFB;color:#374151;font-size:10px;font-weight:600;cursor:pointer;">⚑ Outdated</button>' +
        '</div>' +
        '<button type="button" onclick="SafeHer.safeRoutes.escalateToFir(\'' + escapeHtml(String(rep.id)) + '\')" style="width:100%;margin-top:4px;padding:5px 8px;border:1px solid #9E1B32;border-radius:6px;background:#FFF0F3;color:#9E1B32;font-size:10px;font-weight:700;cursor:pointer;">📄 Draft Complaint Letter</button>'
      );

      var popupHtml =
        '<div style="min-width:195px;font-family:inherit;">' +
          '<span style="display:inline-block;font-size:9px;font-weight:800;padding:2px 6px;border-radius:8px;background:' + badge.bg + ';color:' + badge.color + ';margin-bottom:4px;">' + escapeHtml(badge.text) + '</span>' +
          '<div style="font-weight:700;color:' + color + ';font-size:11px;">' + escapeHtml(rep.category_label || meta.label) + '</div>' +
          '<div style="font-weight:700;font-size:12px;color:#111827;margin-top:1px;">' + escapeHtml(rep.area_name || 'Reported Area') + '</div>' +
          '<div style="font-size:10px;color:#6B7280;margin:2px 0;">' + escapeHtml(rep.age_label || 'Recent') + ' • ' + escapeHtml(precNote) + '</div>' +
          (rep.description ? '<div style="font-size:11px;color:#374151;margin:4px 0;">' + escapeHtml(rep.description) + '</div>' : '') +
          actionsHtml +
        '</div>';

      circle.bindPopup(popupHtml);
    });
  }

  function renderReportsList() {
    var container = document.getElementById('sr-reports-feed');
    if (!container) return;

    if (!reportsCache || reportsCache.length === 0) {
      container.innerHTML =
        '<div style="background:#FFFFFF;border:1px dashed var(--border-color);border-radius:12px;padding:16px;text-align:center;">' +
          '<p style="font-size:12px;font-weight:700;color:var(--text-dark);margin:0 0 4px;">No recent community reports available here.</p>' +
          '<p style="font-size:11px;color:#475569;margin:0;line-height:1.45;">This does not mean the area is confirmed safe. Tap anywhere on the map above to log poor lighting, unsafe stops, or harassment concerns.</p>' +
        '</div>';
      return;
    }

    var html = '';
    var shown = reportsCache.slice(0, 20);
    for (var i = 0; i < shown.length; i++) {
      var rep = shown[i];
      var meta = CATEGORY_META[rep.category] || CATEGORY_META.other;
      var badge = formatVerificationBadge(rep.verification_status, rep.status);
      var distM = Math.round(haversineMeters(currentLat, currentLng, rep.lat, rep.lng));
      var distLabel = distM < 1000 ? ('~' + distM + 'm away') : ('~' + (distM / 1000).toFixed(1) + ' km away');
      var borderColor = rep.status === 'expired' ? '#9CA3AF' : meta.color;
      var expText = rep.status === 'expired' ? 'Expired' : ('Expires in ' + (rep.expires_in_days !== undefined ? rep.expires_in_days : 30) + 'd');

      html +=
        '<div style="background:#FFFFFF;border:1px solid var(--border-color);border-left:4px solid ' + borderColor + ';border-radius:10px;padding:10px 12px;margin-bottom:8px;opacity:' + (rep.status === 'expired' ? '0.78' : '1') + ';">' +
          '<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">' +
            '<div>' +
              '<span style="display:inline-block;font-size:9px;font-weight:800;padding:2px 6px;border-radius:8px;background:' + badge.bg + ';color:' + badge.color + ';margin-bottom:3px;">' + escapeHtml(badge.text) + '</span>' +
              '<div style="font-size:11px;font-weight:700;color:' + borderColor + ';">' + escapeHtml(rep.category_label || meta.label) + '</div>' +
              '<div style="font-size:13px;font-weight:700;color:var(--text-dark);margin-top:1px;">' + escapeHtml(rep.area_name || 'Reported Area') + '</div>' +
            '</div>' +
            '<span style="font-size:10px;font-weight:600;background:#F3F4F6;color:#374151;padding:2px 7px;border-radius:10px;white-space:nowrap;">' + escapeHtml(distLabel) + '</span>' +
          '</div>' +
          (rep.description ? '<p style="font-size:12px;color:#374151;margin:5px 0 6px;line-height:1.4;">' + escapeHtml(rep.description) + '</p>' : '') +
          '<div style="font-size:10px;color:#6B7280;margin-top:4px;">' +
            escapeHtml(rep.age_label || 'Recent') + ' • ' + escapeHtml(expText) + ' • Severity ' + (rep.severity || 3) + '/5 • ' +
            (rep.location_precision === 'intersection' ? 'Street intersection' : 'Approx. ~150m zone') +
          '</div>' +
          (rep.status === 'active' ? (
            '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:8px;">' +
              '<button type="button" onclick="SafeHer.safeRoutes.confirmReport(\'' + escapeHtml(String(rep.id)) + '\')" style="background:#F3F4F6;color:#111827;border:1px solid #D1D5DB;border-radius:8px;padding:3px 9px;font-size:11px;font-weight:700;cursor:pointer;">👍 Confirm (' + (rep.confirmations || 1) + ')</button>' +
              '<button type="button" onclick="SafeHer.safeRoutes.flagReport(\'' + escapeHtml(String(rep.id)) + '\',\'resolved\')" style="background:#F8FAFC;color:#475569;border:1px solid #CBD5E1;border-radius:8px;padding:3px 8px;font-size:10px;font-weight:600;cursor:pointer;">Mark Resolved / Outdated</button>' +
              '<button type="button" onclick="SafeHer.safeRoutes.escalateToFir(\'' + escapeHtml(String(rep.id)) + '\')" style="background:#FFF0F3;color:var(--crimson);border:1px solid #F3C2CE;border-radius:8px;padding:3px 8px;font-size:11px;font-weight:700;cursor:pointer;margin-left:auto;">Draft Complaint</button>' +
            '</div>'
          ) : '') +
        '</div>';
    }
    container.innerHTML = html;
  }

  function escalateToFir(reportId) {
    var rep = null;
    for (var i = 0; i < reportsCache.length; i++) {
      if (String(reportsCache[i].id) === String(reportId)) {
        rep = reportsCache[i];
        break;
      }
    }
    if (!rep) return;

    var meta = CATEGORY_META[rep.category] || CATEGORY_META.other;
    SafeHer.router.go('complaint-letter');
    setTimeout(function() {
      var typeEl = document.getElementById('complaint-incident-type');
      var placeEl = document.getElementById('complaint-place');
      var descEl = document.getElementById('complaint-description');
      if (typeEl) typeEl.value = meta.complaintType || 'street';
      if (placeEl) placeEl.value = rep.area_name || 'Reported Area';
      if (descEl) descEl.value = rep.description || ((rep.category_label || meta.label) + ' reported near ' + (rep.area_name || 'this street') + '.');
      if (SafeHer.helpRights && SafeHer.helpRights.generateComplaintLetter) {
        SafeHer.helpRights.generateComplaintLetter();
      } else if (SafeHer.helpRights && SafeHer.helpRights.updateComplaintPreview) {
        SafeHer.helpRights.updateComplaintPreview();
      }
      if (SafeHer.toast) SafeHer.toast('Pre-filled complaint letter (without exposing private home coordinates).');
    }, 120);
  }

  // ─── Report Submission, Confirmation & Flagging ────────────────
  function onCategoryChange() {
    var catEl = document.getElementById('sr-report-category');
    var noteEl = document.getElementById('sr-category-ttl-note');
    var sevEl = document.getElementById('sr-report-severity');
    if (!catEl || !noteEl) return;
    var meta = CATEGORY_META[catEl.value] || CATEGORY_META.other;
    noteEl.textContent = meta.ttlNote;
    if (sevEl && catEl.value === 'safe_hub') sevEl.value = '1';
  }

  function setDefaultIncidentTime() {
    var dtInput = document.getElementById('sr-report-incident-at');
    if (!dtInput || dtInput.value) return;
    var now = new Date();
    var localIso = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    dtInput.value = localIso;
  }

  function submitReport() {
    var catEl = document.getElementById('sr-report-category');
    var areaEl = document.getElementById('sr-report-area');
    var descEl = document.getElementById('sr-report-desc');
    var sevEl = document.getElementById('sr-report-severity');
    var anonEl = document.getElementById('sr-report-anon');
    var precEl = document.getElementById('sr-report-precision');
    var dtEl = document.getElementById('sr-report-incident-at');
    var submitBtn = document.getElementById('sr-submit-report-btn');

    var lat = pickedLat !== null ? pickedLat : currentLat;
    var lng = pickedLng !== null ? pickedLng : currentLng;
    var category = catEl ? catEl.value : 'verbal_harassment';
    var areaName = areaEl ? areaEl.value.trim() : '';
    var desc = descEl ? descEl.value.trim() : '';
    var severity = sevEl ? parseInt(sevEl.value, 10) : 4;
    var isAnon = anonEl ? !!anonEl.checked : true;
    var precision = precEl ? precEl.value : 'approximate';

    if (!areaName) {
      if (SafeHer.toast) SafeHer.toast('Tap the map or enter a street / landmark name first.');
      return;
    }

    // Client-side PII quick check before sending
    var combined = areaName + ' ' + desc;
    if (/[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/.test(combined) ||
        /(?:\+?\d[\d\s\-]{8,16}\d)/.test(combined) ||
        /(?:https?:\/\/|www\.)\S+/i.test(combined)) {
      if (SafeHer.toast) SafeHer.toast('Please remove phone numbers, emails, or web links before submitting.');
      return;
    }

    var ctxTags = [];
    document.querySelectorAll('.sr-ctx-cb:checked').forEach(function(cb) {
      ctxTags.push(cb.value);
    });

    var incidentIso = null;
    var tod = timeMode;
    if (dtEl && dtEl.value) {
      var parsedDt = new Date(dtEl.value);
      if (!isNaN(parsedDt.getTime())) {
        incidentIso = parsedDt.toISOString();
        var hr = parsedDt.getHours();
        tod = (hr >= 5 && hr < 12) ? 'morning' : (hr < 17 ? 'afternoon' : (hr < 20 ? 'evening' : 'night'));
      }
    }

    var payload = {
      lat: lat,
      lng: lng,
      area_name: areaName,
      category: category,
      severity: severity || 3,
      description: desc,
      supporting_context: ctxTags,
      location_precision: precision,
      incident_at: incidentIso,
      is_anonymous: isAnon,
      time_of_day: tod
    };

    var base = getBaseUrl();
    if (!base || !navigator.onLine) {
      var localItem = {
        id: 'local_' + Date.now(),
        lat: lat,
        lng: lng,
        area_name: areaName,
        category: category,
        category_label: (CATEGORY_META[category] || CATEGORY_META.other).label,
        severity: severity || 3,
        description: desc,
        supporting_context: ctxTags,
        location_precision: precision,
        is_anonymous: isAnon,
        time_of_day: tod,
        age_label: 'Just now',
        expires_in_days: 30,
        confirmations: 1,
        status: 'active',
        verification_status: 'unverified'
      };
      reportsCache.unshift(localItem);
      saveLocalReports(reportsCache);
      afterReportSaved(areaEl, descEl, 'Saved locally (offline mode).');
      return;
    }

    if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Submitting...'; }

    fetch(base + '/api/safety-reports', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify(payload)
    })
    .then(function(r) { return r.json().then(function(j) { return { status: r.status, body: j }; }); })
    .then(function(res) {
      if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = 'Submit Report & Refresh Routes'; }
      if (!res.body || !res.body.ok) {
        if (SafeHer.toast) SafeHer.toast((res.body && res.body.error) || 'Could not save report.');
        return;
      }
      var msg = res.body.deduplicated
        ? (res.body.message || 'Similar nearby report corroborated instead of creating a duplicate pin.')
        : 'Community report logged. Updating map & route analysis...';
      fetchReports(function() {
        afterReportSaved(areaEl, descEl, msg);
      });
    })
    .catch(function() {
      if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = 'Submit Report & Refresh Routes'; }
      if (SafeHer.toast) SafeHer.toast('Network error submitting report. Please try again.');
    });
  }

  function afterReportSaved(areaEl, descEl, msg) {
    if (areaEl) areaEl.value = '';
    if (descEl) descEl.value = '';
    document.querySelectorAll('.sr-ctx-cb:checked').forEach(function(cb) { cb.checked = false; });
    if (pickPinMarker && mapInstance) {
      mapInstance.removeLayer(pickPinMarker);
      pickPinMarker = null;
    }
    pickedLat = null;
    pickedLng = null;
    renderHazardsOnMap();
    renderReportsList();
    updateTelemetry();
    if (lastDestination) {
      queryRealOsrmRoutes(lastDestination.lat, lastDestination.lng, lastDestination.name);
    }
    if (SafeHer.toast) SafeHer.toast(msg || 'Community report submitted.');
  }

  function confirmReport(reportId) {
    var base = getBaseUrl();
    if (!base || !navigator.onLine || !/^\d+$/.test(String(reportId))) {
      if (SafeHer.toast) SafeHer.toast('Connect to the backend to corroborate reports.');
      return;
    }

    fetch(base + '/api/safety-reports/' + reportId + '/confirm', {
      method: 'POST',
      headers: getAuthHeaders()
    })
    .then(function(r) { return r.json().then(function(j) { return { ok: r.ok, body: j }; }); })
    .then(function(res) {
      if (!res.body || !res.body.ok) {
        if (SafeHer.toast) SafeHer.toast((res.body && res.body.error) || 'Unable to confirm report.');
        return;
      }
      if (SafeHer.toast) SafeHer.toast('Corroboration recorded. Updating route analysis...');
      if (mapInstance) mapInstance.closePopup();
      fetchReports(function() {
        if (lastDestination) queryRealOsrmRoutes(lastDestination.lat, lastDestination.lng, lastDestination.name);
      });
    })
    .catch(function() {
      if (SafeHer.toast) SafeHer.toast('Failed to confirm report.');
    });
  }

  function flagReport(reportId, reason) {
    var base = getBaseUrl();
    if (!base || !navigator.onLine || !/^\d+$/.test(String(reportId))) return;

    fetch(base + '/api/safety-reports/' + reportId + '/flag', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify({ reason: reason || 'outdated' })
    })
    .then(function(r) { return r.json().then(function(j) { return { body: j }; }); })
    .then(function(res) {
      if (res.body && res.body.ok) {
        if (SafeHer.toast) SafeHer.toast((res.body.data && res.body.data.message) || 'Feedback recorded.');
        if (mapInstance) mapInstance.closePopup();
        fetchReports(function() {
          if (lastDestination) queryRealOsrmRoutes(lastDestination.lat, lastDestination.lng, lastDestination.name);
        });
      } else {
        if (SafeHer.toast) SafeHer.toast((res.body && res.body.error) || 'Could not submit flag.');
      }
    })
    .catch(function() {
      if (SafeHer.toast) SafeHer.toast('Network error recording feedback.');
    });
  }

  // ─── Verifiable OSRM Metadata Extraction & Route Scoring ────────
  function extractRoadStats(osrmRoute, profile) {
    var legs = osrmRoute.legs || [];
    var roadNames = [];
    var unnamedSteps = 0;
    var namedSteps = 0;
    var hasRefRoads = false;
    var totalSteps = 0;

    legs.forEach(function(leg) {
      (leg.steps || []).forEach(function(st) {
        if (st.maneuver && st.maneuver.type === 'arrive') return;
        totalSteps++;
        var name = (st.name || '').trim();
        var ref = (st.ref || '').trim();
        if (ref) hasRefRoads = true;
        if (name) {
          namedSteps++;
          if (roadNames.indexOf(name) === -1 && roadNames.length < 3) {
            roadNames.push(name);
          }
        } else {
          unnamedSteps++;
        }
      });
    });

    var namedPct = totalSteps > 0 ? Math.round((namedSteps / totalSteps) * 100) : 0;
    var unnamedPct = totalSteps > 0 ? Math.round((unnamedSteps / totalSteps) * 100) : 100;
    var viaText = roadNames.length > 0
      ? ('via ' + roadNames.join(' → '))
      : (profile === 'driving' ? 'Unnamed road corridor' : 'Unnamed pedestrian path');

    return {
      viaText: viaText,
      named_pct: namedPct,
      unnamed_pct: unnamedPct,
      has_ref_roads: hasRefRoads
    };
  }

  function countNearbyHavensOnRoute(pts) {
    var count = 0;
    safeHavensCache.forEach(function(h) {
      if (pointToPolylineMeters(h.lat, h.lng, pts) <= 300) {
        count++;
      }
    });
    return count;
  }

  function scoreRoutesOfflineFallback(candidates) {
    return candidates.map(function(rt, idx) {
      var hazards = [];
      reportsCache.forEach(function(rep) {
        if (rep.status === 'expired' || rep.category === 'safe_hub') return;
        var d = pointToPolylineMeters(rep.lat, rep.lng, rt.points);
        if (d <= 250) {
          hazards.push({
            id: rep.id,
            category: rep.category,
            category_label: rep.category_label || (CATEGORY_META[rep.category] || CATEGORY_META.other).label,
            area_name: rep.area_name,
            distance_m: Math.round(d),
            verification_status: rep.verification_status || 'unverified',
            age_label: rep.age_label || 'Recent',
            severity: rep.severity || 3,
            confirmations: rep.confirmations || 1
          });
        }
      });
      var cov = rt.road_stats.named_pct >= 70 && havensSource !== 'unavailable' ? 'Moderate' : 'Limited';
      return {
        index: idx,
        caution_level: hazards.length > 0 ? 'Moderate Caution' : 'Limited Data (Unverified)',
        data_coverage: cov,
        hazards_count: hazards.length,
        hazards: hazards,
        nearby_havens_count: rt.nearby_havens_count,
        positive_factors: [
          rt.road_stats.named_pct + '% of OSRM route steps carry street names',
          rt.nearby_havens_count + ' mapped OSM public place(s) within 300m'
        ],
        caution_factors: hazards.map(function(h) {
          return h.category_label + ' (' + h.verification_status + ') ~' + h.distance_m + 'm from route';
        }),
        missing_data: [
          'Offline/fallback mode: server trend weighting & OSM lighting tags unavailable',
          'Lack of reports does not confirm safety'
        ],
        comparison_tags: hazards.length === 0 ? ['Offline Evaluation'] : [hazards.length + ' Local Report(s)']
      };
    });
  }

  function findSafeRoutes() {
    var input = document.getElementById('sr-dest-input');
    var query = input ? input.value.trim() : '';
    var resultsEl = document.getElementById('sr-routes-results');

    if (!query) {
      if (SafeHer.toast) SafeHer.toast('Enter a destination street, metro, or landmark.');
      return;
    }

    if (resultsEl) {
      resultsEl.innerHTML = '<div style="font-size:12px;color:var(--text-gray);padding:14px;text-align:center;">Looking up destination and real OpenStreetMap route options...</div>';
    }

    var viewbox = (currentLng - 0.15) + ',' + (currentLat + 0.15) + ',' + (currentLng + 0.15) + ',' + (currentLat - 0.15);
    var nomUrl = 'https://nominatim.openstreetmap.org/search?format=json&limit=1&viewbox=' + encodeURIComponent(viewbox) + '&q=' + encodeURIComponent(query);

    fetch(nomUrl)
      .then(function(r) { return r.json(); })
      .then(function(places) {
        if (!places || places.length === 0) {
          if (resultsEl) {
            resultsEl.innerHTML = '<div style="background:#FFF5F5;border:1px solid #FECACA;border-radius:10px;padding:12px;font-size:12px;color:#991B1B;">Could not locate "' + escapeHtml(query) + '" on OpenStreetMap. Try including neighborhood or city name.</div>';
          }
          return;
        }
        var destLat = parseFloat(places[0].lat);
        var destLng = parseFloat(places[0].lon);
        var destName = places[0].display_name.split(',').slice(0, 2).join(', ');
        lastDestination = { lat: destLat, lng: destLng, name: destName };

        var midLat = (currentLat + destLat) / 2;
        var midLng = (currentLng + destLng) / 2;
        var spanM = Math.min(4500, Math.max(2000, Math.round(haversineMeters(currentLat, currentLng, destLat, destLng) * 0.7)));

        Promise.all([
          new Promise(function(resolve) { fetchSafeHavens(midLat, midLng, spanM, function() { resolve(); }); }),
          new Promise(function(resolve) { fetchCorridorOsmCoverage(currentLat, currentLng, destLat, destLng, function() { resolve(); }); })
        ]).then(function() {
          queryRealOsrmRoutes(destLat, destLng, destName);
        });
      })
      .catch(function() {
        if (resultsEl) {
          resultsEl.innerHTML = '<div style="background:#FFF5F5;border:1px solid #FECACA;border-radius:10px;padding:12px;font-size:12px;color:#991B1B;">Unable to reach OpenStreetMap Nominatim service. Check your internet connection and retry.</div>';
        }
      });
  }

  function formatEtaLabel(secs) {
    var totalMins = Math.max(1, Math.round((secs || 0) / 60));
    if (totalMins < 60) return '~' + totalMins + 'm';
    var hrs = Math.floor(totalMins / 60);
    var rem = totalMins % 60;
    return '~' + hrs + 'h' + (rem > 0 ? (' ' + rem + 'm') : '');
  }

  function queryRealOsrmRoutes(destLat, destLng, destName) {
    var footUrl = 'https://router.project-osrm.org/route/v1/foot/' +
      currentLng + ',' + currentLat + ';' + destLng + ',' + destLat +
      '?alternatives=3&steps=true&overview=full&geometries=geojson';

    var roadUrl = 'https://router.project-osrm.org/route/v1/driving/' +
      currentLng + ',' + currentLat + ';' + destLng + ',' + destLat +
      '?alternatives=3&steps=true&overview=full&geometries=geojson';

    Promise.all([
      fetch(footUrl).then(function(r) { return r.json(); }).catch(function() { return null; }),
      fetch(roadUrl).then(function(r) { return r.json(); }).catch(function() { return null; })
    ]).then(function(responses) {
      var candidates = [];
      var seenSignatures = {};

      function collectRoutes(res, profile) {
        if (!res || !Array.isArray(res.routes)) return;
        res.routes.forEach(function(rt) {
          var pts = (rt.geometry && rt.geometry.coordinates || []).map(function(c) { return [c[1], c[0]]; });
          if (pts.length < 2) return;
          var mid = pts[Math.floor(pts.length / 2)];
          var sig = Math.round((rt.distance || 0) / 80) + '_' + mid[0].toFixed(3) + '_' + mid[1].toFixed(3);
          if (seenSignatures[sig]) return;
          seenSignatures[sig] = true;

          var stats = extractRoadStats(rt, profile);
          // OSRM demo server often returns car speeds even on /foot/, so compute realistic pedestrian & cab ETAs directly from distance
          var distMeters = rt.distance || 0;
          var walkSecs = Math.max(60, Math.round(distMeters / 1.33)); // ~4.8 km/h walking
          var cabSecs = Math.max(180, Math.round(distMeters / 8.33) + 180); // ~30 km/h + 3m buffer

          candidates.push({
            profile: profile,
            points: pts,
            distance_m: distMeters,
            duration_s: walkSecs,
            walk_s: walkSecs,
            cab_s: cabSecs,
            viaText: stats.viaText,
            road_stats: {
              named_pct: stats.named_pct,
              unnamed_pct: stats.unnamed_pct,
              has_ref_roads: stats.has_ref_roads
            },
            nearby_havens_count: countNearbyHavensOnRoute(pts),
            havens_source: havensSource,
            osm_coverage: osmCoverageCache || {}
          });
        });
      }

      // Collect genuine routes returned by OSRM without inventing synthetic alternatives
      collectRoutes(responses[0], 'foot');
      collectRoutes(responses[1], 'driving');

      if (candidates.length === 0) {
        var el = document.getElementById('sr-routes-results');
        if (el) {
          el.innerHTML = '<div style="padding:12px;font-size:12px;color:#991B1B;background:#FFF5F5;border:1px solid #FECACA;border-radius:10px;">OSRM routing service returned no paths for these coordinates.</div>';
        }
        return;
      }

      var subset = candidates.slice(0, 3);
      var base = getBaseUrl();
      if (base && navigator.onLine) {
        fetch(base + '/api/safe-routes/score', {
          method: 'POST',
          headers: getAuthHeaders(),
          body: JSON.stringify({ routes: subset, time_mode: timeMode })
        })
        .then(function(r) { return r.json(); })
        .then(function(json) {
          if (json && json.ok && Array.isArray(json.data) && json.data.length > 0 && json.data[0].caution_level) {
            renderAnalyzedRoutes(subset, json.data, destLat, destLng, destName);
          } else {
            renderAnalyzedRoutes(subset, scoreRoutesOfflineFallback(subset), destLat, destLng, destName);
          }
        })
        .catch(function() {
          renderAnalyzedRoutes(subset, scoreRoutesOfflineFallback(subset), destLat, destLng, destName);
        });
      } else {
        renderAnalyzedRoutes(subset, scoreRoutesOfflineFallback(subset), destLat, destLng, destName);
      }
    });
  }

  function renderAnalyzedRoutes(rawCandidates, analyzedList, destLat, destLng, destName) {
    lastRoutes = analyzedList.map(function(item) {
      var src = rawCandidates[item.index] || rawCandidates[0];
      return {
        index: item.index,
        points: src.points,
        distance_m: src.distance_m,
        duration_s: src.duration_s,
        walk_s: src.walk_s || src.duration_s,
        cab_s: src.cab_s || Math.max(180, Math.round((src.distance_m || 0) / 8.33) + 180),
        profile: src.profile,
        viaText: src.viaText,
        caution_level: item.caution_level || 'Limited Data (Unverified)',
        data_coverage: item.data_coverage || 'Limited',
        hazards_count: item.hazards_count || 0,
        hazards: item.hazards || [],
        nearby_havens_count: item.nearby_havens_count || 0,
        positive_factors: item.positive_factors || [],
        caution_factors: item.caution_factors || [],
        missing_data: item.missing_data || [],
        comparison_tags: item.comparison_tags || [],
        destLat: destLat,
        destLng: destLng,
        destName: destName
      };
    });

    selectedRouteIndex = 0;
    drawRoutePolylinesOnMap();
    renderRouteComparisonCards();
  }

  function drawRoutePolylinesOnMap() {
    if (!routeLayer || typeof L === 'undefined' || lastRoutes.length === 0) return;
    routeLayer.clearLayers();
    var allLatLngs = [];

    // Draw unselected routes beneath the selected route
    for (var i = lastRoutes.length - 1; i >= 0; i--) {
      if (i === selectedRouteIndex) continue;
      drawSingleRoutePolyline(lastRoutes[i], i, false, allLatLngs);
    }
    if (lastRoutes[selectedRouteIndex]) {
      drawSingleRoutePolyline(lastRoutes[selectedRouteIndex], selectedRouteIndex, true, allLatLngs);
    }

    var first = lastRoutes[0];
    L.marker([first.destLat, first.destLng]).addTo(routeLayer).bindPopup('<b>Destination:</b> ' + escapeHtml(first.destName));
    if (allLatLngs.length > 0 && mapInstance) {
      mapInstance.fitBounds(L.latLngBounds(allLatLngs), { padding: [26, 26] });
    }
  }

  function drawSingleRoutePolyline(r, idx, isSelected, allLatLngs) {
    var color = isSelected ? '#A80F3C' : '#64748B';
    var line = L.polyline(r.points, {
      color: color,
      weight: isSelected ? 6 : 4,
      opacity: isSelected ? 0.95 : 0.65,
      dashArray: isSelected ? null : '7, 7'
    }).addTo(routeLayer);

    line.on('click', function() {
      selectRoute(idx);
    });
    line.bindPopup(
      '<b>Option ' + String.fromCharCode(65 + idx) + ': ' + escapeHtml(r.caution_level) + '</b><br/>' +
      escapeHtml(r.viaText) + '<br/>' +
      (r.distance_m / 1000).toFixed(2) + ' km • Coverage: ' + escapeHtml(r.data_coverage)
    );
    for (var k = 0; k < r.points.length; k += Math.max(1, Math.floor(r.points.length / 25))) {
      allLatLngs.push(r.points[k]);
    }
  }

  function selectRoute(idx) {
    if (idx < 0 || idx >= lastRoutes.length) return;
    selectedRouteIndex = idx;
    drawRoutePolylinesOnMap();
    renderRouteComparisonCards();
  }

  function getCautionColors(level) {
    if (level.indexOf('Higher') !== -1) return { bg: '#FEE2E2', color: '#991B1B' };
    if (level.indexOf('Moderate') !== -1) return { bg: '#FEF3C7', color: '#92400E' };
    if (level.indexOf('Lower') !== -1) return { bg: '#DCFCE7', color: '#166534' };
    return { bg: '#F1F5F9', color: '#334155' };
  }

  function renderRouteComparisonCards() {
    var resultsEl = document.getElementById('sr-routes-results');
    if (!resultsEl || lastRoutes.length === 0) return;

    var singleNotice = lastRoutes.length === 1
      ? '<div style="background:#FFFBEB;border:1px solid #FDE68A;border-radius:10px;padding:8px 10px;margin-bottom:10px;font-size:11px;color:#92400E;">OSRM returned 1 direct route between these points — no alternative path is available from the routing engine.</div>'
      : '<div style="font-size:11px;color:#475569;margin-bottom:8px;">Showing <strong>' + lastRoutes.length + ' real route options</strong> ordered by available infrastructure &amp; report context. Tap any route to inspect details.</div>';

    var html = singleNotice;

    lastRoutes.forEach(function(r, idx) {
      var isSelected = (idx === selectedRouteIndex);
      var optionLetter = String.fromCharCode(65 + idx);
      var badge = getCautionColors(r.caution_level);
      var km = (r.distance_m / 1000).toFixed(2);
      var walkTxt = formatEtaLabel(r.walk_s || r.duration_s);
      var cabTxt = formatEtaLabel(r.cab_s);
      var etaSummary = r.distance_m > 3500 ? (cabTxt + ' cab • ' + walkTxt + ' walk') : (walkTxt + ' walk • ' + cabTxt + ' cab');
      var gmapsUrl = 'https://www.google.com/maps/dir/?api=1&origin=' + currentLat + ',' + currentLng +
        '&destination=' + r.destLat + ',' + r.destLng + '&travelmode=' + (r.distance_m > 3500 ? 'driving' : 'walking');

      var tagsHtml = (r.comparison_tags || []).map(function(t) {
        return '<span style="font-size:10px;font-weight:700;background:#F3F4F6;color:#1F2937;padding:2px 7px;border-radius:10px;">' + escapeHtml(t) + '</span>';
      }).join(' ');

      var posHtml = (r.positive_factors || []).map(function(f) {
        return '<div style="color:#166534;">✓ ' + escapeHtml(f) + '</div>';
      }).join('');

      var cautHtml = (r.caution_factors || []).map(function(f) {
        return '<div style="color:#991B1B;">⚠ ' + escapeHtml(f) + '</div>';
      }).join('');

      var missHtml = (r.missing_data || []).map(function(f) {
        return '<div style="color:#475569;">ℹ ' + escapeHtml(f) + '</div>';
      }).join('');
      var factorsBody = posHtml + cautHtml + missHtml;

      var matchedListHtml = '';
      if (isSelected && r.hazards && r.hazards.length > 0) {
        matchedListHtml = '<div style="margin-top:8px;border-top:1px dashed #E5E7EB;padding-top:8px;">' +
          '<div style="font-size:10px;font-weight:700;color:#6B7280;text-transform:uppercase;margin-bottom:4px;">Recent Reports Near Option ' + optionLetter + ' (&le;250m)</div>' +
          r.hazards.slice(0, 3).map(function(h) {
            var catLbl = h.category_label || (CATEGORY_META[h.category] && CATEGORY_META[h.category].label) || h.category;
            var vsLbl = h.verification_status || 'unverified';
            var ageLbl = h.age_label || 'Recent';
            return '<div style="font-size:11px;padding:5px 7px;background:#FFF5F5;border-radius:6px;margin-bottom:4px;display:flex;justify-content:space-between;align-items:center;gap:6px;">' +
              '<div><strong>' + escapeHtml(catLbl) + '</strong> (' + escapeHtml(vsLbl) + ', ' + escapeHtml(ageLbl) + ')<br/><span style="color:#6B7280;">' + escapeHtml(h.area_name) + ' • ~' + h.distance_m + 'm from route</span></div>' +
              '<button type="button" onclick="event.stopPropagation();SafeHer.safeRoutes.confirmReport(\'' + escapeHtml(String(h.id)) + '\')" style="border:1px solid #D1D5DB;background:#FFF;border-radius:6px;padding:3px 7px;font-size:10px;font-weight:700;cursor:pointer;white-space:nowrap;">👍 ' + (h.confirmations || 1) + '</button>' +
            '</div>';
          }).join('') +
        '</div>';
      }

      html +=
        '<div onclick="SafeHer.safeRoutes.selectRoute(' + idx + ')" style="background:#FFFFFF;border:' + (isSelected ? '2px solid var(--crimson)' : '1px solid var(--border-color)') + ';border-radius:12px;padding:12px;margin-bottom:10px;cursor:pointer;">' +
          '<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;margin-bottom:6px;">' +
            '<div>' +
              '<div style="font-size:13px;font-weight:800;color:#111827;">Option ' + optionLetter + ' • ' + km + ' km (' + etaSummary + ')</div>' +
              '<div style="font-size:11px;font-weight:600;color:#4B5563;margin-top:2px;">' + escapeHtml(r.viaText) + '</div>' +
            '</div>' +
            '<div style="text-align:right;flex-shrink:0;">' +
              '<span style="display:inline-block;background:' + badge.bg + ';color:' + badge.color + ';font-size:10px;font-weight:800;padding:3px 8px;border-radius:10px;white-space:nowrap;">' + escapeHtml(r.caution_level) + '</span>' +
              '<div style="font-size:9px;color:#6B7280;margin-top:2px;">Data Coverage: <strong>' + escapeHtml(r.data_coverage) + '</strong></div>' +
            '</div>' +
          '</div>' +
          (tagsHtml ? '<div style="display:flex;flex-wrap:wrap;gap:4px;margin-bottom:8px;">' + tagsHtml + '</div>' : '') +
          (factorsBody ? '<div style="display:flex;flex-direction:column;gap:4px;font-size:11px;background:#F9FAFB;border-radius:8px;padding:8px;line-height:1.4;">' + factorsBody + '</div>' : '') +
          matchedListHtml +
          '<div style="display:flex;gap:6px;margin-top:8px;" onclick="event.stopPropagation();">' +
            '<button type="button" onclick="SafeHer.safeRoutes.launchEscortOnRoute(' + idx + ')" class="btn btn-crimson" style="flex:1.2;height:34px;min-height:34px;font-size:11px;padding:0 8px;">Start Route Escort</button>' +
            '<a href="' + escapeHtml(gmapsUrl) + '" target="_blank" rel="noopener noreferrer" class="btn btn-outline" style="flex:0.8;height:34px;min-height:34px;font-size:11px;padding:0 8px;text-decoration:none;">Google Maps</a>' +
          '</div>' +
        '</div>';
    });

    resultsEl.innerHTML = html;
  }

  function setTimeMode(mode) {
    timeMode = (mode === 'day') ? 'day' : 'night';
    var dayBtn = document.getElementById('sr-time-day');
    var nightBtn = document.getElementById('sr-time-night');
    if (dayBtn) {
      dayBtn.style.background = timeMode === 'day' ? '#FFFFFF' : 'transparent';
      dayBtn.style.color = timeMode === 'day' ? '#111827' : '#4B5563';
    }
    if (nightBtn) {
      nightBtn.style.background = timeMode === 'night' ? '#111827' : 'transparent';
      nightBtn.style.color = timeMode === 'night' ? '#FFFFFF' : '#4B5563';
    }
    updateTelemetry();
    if (lastRoutes.length > 0 && lastDestination) {
      queryRealOsrmRoutes(lastDestination.lat, lastDestination.lng, lastDestination.name);
    }
  }

  var sortedPreviewHavens = [];

  function renderNearestSafeHavensPreview() {
    var resultsEl = document.getElementById('sr-routes-results');
    if (!resultsEl || lastRoutes.length > 0) return;

    if (!safeHavensCache || safeHavensCache.length === 0) {
      var msg = havensSource === 'unavailable'
        ? 'Public facility lookup from OpenStreetMap is temporarily unavailable. You can still enter a destination above to compare routes.'
        : 'Enter a destination above to compare route options using road data, mapped public places, and community reports.';
      resultsEl.innerHTML =
        '<div style="background:#FFFFFF;border:1px solid var(--border-color);border-radius:12px;padding:12px;font-size:12px;color:var(--text-gray);text-align:center;">' + msg + '</div>';
      return;
    }

    sortedPreviewHavens = safeHavensCache.map(function(h) {
      return {
        lat: h.lat,
        lng: h.lng,
        name: h.name,
        amenity: h.amenity,
        dist: Math.round(haversineMeters(currentLat, currentLng, h.lat, h.lng))
      };
    }).sort(function(a, b) {
      var aPri = (a.amenity === 'police' || a.amenity === 'hospital') ? 0 : 300;
      var bPri = (b.amenity === 'police' || b.amenity === 'hospital') ? 0 : 300;
      return (a.dist + aPri) - (b.dist + bPri);
    }).slice(0, 4);

    var srcLabel = havensSource === 'overpass' ? 'OpenStreetMap Overpass' : 'OSM Nominatim Fallback';
    var html = '<p style="font-size:11px;font-weight:700;color:var(--text-gray);text-transform:uppercase;margin:4px 0 6px;">Nearby Mapped Public Places (' + escapeHtml(srcLabel) + ')</p>' +
      '<p style="font-size:10px;color:#6B7280;margin:0 0 8px;">Opening hours &amp; staffing are not guaranteed live.</p>';
    sortedPreviewHavens.forEach(function(h, idx) {
      var meta = HAVEN_META[h.amenity] || HAVEN_META.police;
      var distTxt = h.dist < 1000 ? (h.dist + ' m') : ((h.dist / 1000).toFixed(1) + ' km');
      html +=
        '<div style="background:#FFFFFF;border:1px solid var(--border-color);border-radius:10px;padding:10px 12px;margin-bottom:8px;display:flex;align-items:center;justify-content:space-between;gap:10px;">' +
          '<div style="min-width:0;flex:1;">' +
            '<div style="font-size:10px;font-weight:800;color:' + meta.color + ';">' + escapeHtml(meta.label.toUpperCase()) + ' • ~' + distTxt + '</div>' +
            '<div style="font-size:13px;font-weight:700;color:var(--text-dark);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">' + escapeHtml(h.name) + '</div>' +
          '</div>' +
          '<button type="button" onclick="SafeHer.safeRoutes.routeToHaven(' + idx + ')" class="btn btn-outline" style="height:32px;min-height:32px;padding:0 10px;font-size:11px;border-color:var(--crimson);color:var(--crimson);white-space:nowrap;">Compare Routes</button>' +
        '</div>';
    });
    resultsEl.innerHTML = html;
  }

  function routeToHaven(idx) {
    var h = sortedPreviewHavens[idx];
    if (!h) return;
    var input = document.getElementById('sr-dest-input');
    if (input) input.value = h.name;
    lastDestination = { lat: h.lat, lng: h.lng, name: h.name };
    var resultsEl = document.getElementById('sr-routes-results');
    if (resultsEl) {
      resultsEl.innerHTML = '<div style="font-size:12px;color:var(--text-gray);padding:14px;text-align:center;">Comparing real routes to ' + escapeHtml(h.name) + '...</div>';
    }
    fetchCorridorOsmCoverage(currentLat, currentLng, h.lat, h.lng, function() {
      queryRealOsrmRoutes(h.lat, h.lng, h.name);
    });
  }

  function quickCategory(cat, sev) {
    var catEl = document.getElementById('sr-report-category');
    var sevEl = document.getElementById('sr-report-severity');
    if (catEl) catEl.value = cat;
    if (sevEl && sev) sevEl.value = String(sev);
    onCategoryChange();
    if (pickedLat === null) {
      useCurrentLocationForReport();
    }
  }

  function launchEscortOnRoute(idx) {
    var r = lastRoutes[idx !== undefined ? idx : selectedRouteIndex] || lastRoutes[0];
    if (r && SafeHer.escort && SafeHer.escort.prefillFromSafeRoute) {
      var isLong = (r.distance_m || 0) > 3500;
      var cleanDestName = String(r.destName || 'Destination').replace(/\s+/g, ' ').trim();
      SafeHer.escort.prefillFromSafeRoute(
        { lat: r.destLat, lng: r.destLng, name: cleanDestName },
        r.points,
        isLong ? 'driving' : 'walking',
        r.distance_m,
        isLong ? (r.cab_s || r.duration_s) : (r.walk_s || r.duration_s)
      );
      if (SafeHer.toast) SafeHer.toast('Selected route loaded into Route Escort Mode.');
      return;
    }
    if (SafeHer.escort && SafeHer.escort.open) SafeHer.escort.open();
    else SafeHer.router.go('escort');
  }

  function setFeedFilter(val) {
    feedFilter = val || 'active';
    fetchReports();
  }

  function switchTab(mode) {
    selectedMode = mode === 'report' ? 'report' : 'routes';
    var routesPanel = document.getElementById('sr-panel-routes');
    var reportPanel = document.getElementById('sr-panel-report');
    var tabRoutes = document.getElementById('sr-tab-routes');
    var tabReport = document.getElementById('sr-tab-report');

    if (routesPanel) routesPanel.style.display = (selectedMode === 'routes') ? 'block' : 'none';
    if (reportPanel) reportPanel.style.display = (selectedMode === 'report') ? 'block' : 'none';

    if (tabRoutes) {
      tabRoutes.style.background = (selectedMode === 'routes') ? 'var(--crimson)' : '#F3F4F6';
      tabRoutes.style.color = (selectedMode === 'routes') ? '#FFFFFF' : '#374151';
    }
    if (tabReport) {
      tabReport.style.background = (selectedMode === 'report') ? 'var(--crimson)' : '#F3F4F6';
      tabReport.style.color = (selectedMode === 'report') ? '#FFFFFF' : '#374151';
    }

    if (selectedMode === 'report') {
      setDefaultIncidentTime();
      onCategoryChange();
      if (pickedLat === null) {
        var areaInput = document.getElementById('sr-report-area');
        if (areaInput && !areaInput.value.trim()) {
          reverseGeocodeSpot(currentLat, currentLng);
        }
      }
    }
  }

  function open(mode) {
    selectedMode = mode === 'report' ? 'report' : 'routes';
    SafeHer.router.go('safe-routes');
  }

  function refreshHomeBadge() {
    var cached = SafeHer.getLastLocation ? SafeHer.getLastLocation() : null;
    if (cached) {
      currentLat = cached.lat;
      currentLng = cached.lng;
    }
    reportsCache = loadLocalReports();
    fetchSafeHavens(currentLat, currentLng, 2000);
    fetchReports();
  }

  function onShow() {
    var cached = SafeHer.getLastLocation ? SafeHer.getLastLocation() : null;
    if (cached) {
      currentLat = cached.lat;
      currentLng = cached.lng;
    }
    initMap();
    switchTab(selectedMode);
    setTimeMode(timeMode);
    fetchReports();
    fetchSafeHavens(currentLat, currentLng, 2500);

    if (navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(function(pos) {
        currentLat = pos.coords.latitude;
        currentLng = pos.coords.longitude;
        if (SafeHer.setLastLocation) SafeHer.setLastLocation(currentLat, currentLng);
        if (mapInstance) {
          mapInstance.setView([currentLat, currentLng]);
          if (userMarker) userMarker.setLatLng([currentLat, currentLng]);
        }
        fetchReports();
        fetchSafeHavens(currentLat, currentLng, 2500);
      }, function() {}, { timeout: 5000, enableHighAccuracy: true });
    }
  }

  function init() {
    SafeHer.router.onShow('safe-routes', onShow);
    SafeHer.router.onShow('home', refreshHomeBadge);
  }

  return {
    init: init,
    open: open,
    switchTab: switchTab,
    setTimeMode: setTimeMode,
    setFeedFilter: setFeedFilter,
    onCategoryChange: onCategoryChange,
    findSafeRoutes: findSafeRoutes,
    selectRoute: selectRoute,
    useCurrentLocationForReport: useCurrentLocationForReport,
    quickCategory: quickCategory,
    submitReport: submitReport,
    confirmReport: confirmReport,
    flagReport: flagReport,
    escalateToFir: escalateToFir,
    routeToHaven: routeToHaven,
    launchEscortOnRoute: launchEscortOnRoute
  };
})();
