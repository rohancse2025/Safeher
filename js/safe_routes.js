// js/safe_routes.js – Real Geospatial Safe Route Engine (OSRM + Overpass OSM) & Harassment Reporting Platform
SafeHer.safeRoutes = (function() {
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
  var safeHavensCache = [];
  var lastDestination = null;
  var lastRoutes = [];
  var selectedMode = 'routes';
  var timeMode = (new Date().getHours() >= 19 || new Date().getHours() <= 5) ? 'night' : 'day';

  var OVERPASS_ENDPOINTS = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://lz4.overpass-api.de/api/interpreter'
  ];

  var CATEGORY_META = {
    harassment: { label: 'Street Harassment / Eve-Teasing', color: '#DC2626', complaintType: 'street' },
    stalking: { label: 'Stalking / Following', color: '#B91C1C', complaintType: 'street' },
    poor_lighting: { label: 'Dark / Broken Streetlights', color: '#D97706', complaintType: 'other' },
    isolated: { label: 'Isolated / Deserted Stretch', color: '#EA580C', complaintType: 'other' },
    suspicious: { label: 'Suspicious Gathering / Loitering', color: '#E11D48', complaintType: 'street' },
    unsafe_transport: { label: 'Unsafe Transit / Auto Stand', color: '#9333EA', complaintType: 'street' },
    safe_hub: { label: 'Verified Safe Hub / Well-Lit', color: '#16A34A', complaintType: 'other' }
  };

  var HAVEN_META = {
    police: { label: 'Police Station', color: '#1D4ED8', badge: 'POL' },
    hospital: { label: 'Hospital', color: '#059669', badge: 'HOS' },
    clinic: { label: 'Medical Clinic', color: '#10B981', badge: 'MED' },
    pharmacy: { label: 'Pharmacy', color: '#0D9488', badge: 'PHM' },
    fuel: { label: '24/7 Fuel Station', color: '#0284C7', badge: 'FUEL' },
    atm: { label: 'Bank / ATM', color: '#4F46E5', badge: 'ATM' }
  };

  function escapeHtml(str) {
    return SafeHer.escapeHtml ? SafeHer.escapeHtml(str) : String(str || '');
  }

  function getBaseUrl() {
    if (window.SafeHerConfig && window.SafeHerConfig.API_BASE) {
      return window.SafeHerConfig.API_BASE.replace(/\/+$/, '');
    }
    return '';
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

  function loadLocalReports() {
    var saved = (SafeHer.storage && SafeHer.storage.get) ? SafeHer.storage.get('safety_reports') : null;
    if (!Array.isArray(saved)) return [];
    // Purge legacy hardcoded demo seed records if present
    return saved.filter(function(r) {
      return r && String(r.id || '').indexOf('seed_') !== 0;
    });
  }

  function saveLocalReports(list) {
    if (SafeHer.storage && SafeHer.storage.set) {
      SafeHer.storage.set('safety_reports', list);
    }
  }

  // ─── Real OpenStreetMap Safe Havens Query (Overpass API) ───
  function fetchSafeHavens(lat, lng, radiusM, callback) {
    var cacheKey = 'osm_havens_' + lat.toFixed(2) + '_' + lng.toFixed(2);
    try {
      var cached = sessionStorage.getItem(cacheKey);
      if (cached) {
        var parsed = JSON.parse(cached);
        if (parsed && parsed.ts && (Date.now() - parsed.ts < 600000)) {
          safeHavensCache = parsed.items || [];
          renderHavensOnMap();
          updateTelemetry();
          if (lastRoutes.length === 0) renderNearestSafeHavensPreview();
          if (callback) callback(safeHavensCache);
          return;
        }
      }
    } catch(e) {}

    var q = '[out:json][timeout:12];(' +
      'node["amenity"~"police|hospital|clinic|pharmacy|fuel"](around:' + (radiusM || 2500) + ',' + lat + ',' + lng + ');' +
      'way["amenity"~"police|hospital"](around:' + (radiusM || 2500) + ',' + lat + ',' + lng + ');' +
      ');out center 45;';

    function fetchHavensFromNominatim() {
      var dLng = 0.045;
      var dLat = 0.045;
      var viewbox = (lng - dLng) + ',' + (lat + dLat) + ',' + (lng + dLng) + ',' + (lat - dLat);
      var queries = [
        { q: 'police station', amenity: 'police' },
        { q: 'hospital', amenity: 'hospital' },
        { q: 'pharmacy', amenity: 'pharmacy' }
      ];
      Promise.all(queries.map(function(item) {
        var u = 'https://nominatim.openstreetmap.org/search?format=json&limit=5&bounded=1&viewbox=' +
          encodeURIComponent(viewbox) + '&q=' + encodeURIComponent(item.q);
        return fetch(u)
          .then(function(r) { return r.json(); })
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
          .catch(function() { return []; });
      })).then(function(results) {
        var merged = [];
        var seen = {};
        results.forEach(function(arr) {
          arr.forEach(function(h) {
            if (!isNaN(h.lat) && !isNaN(h.lng) && !seen[h.id]) {
              seen[h.id] = true;
              merged.push(h);
            }
          });
        });
        if (merged.length > 0) {
          safeHavensCache = merged;
          try {
            sessionStorage.setItem(cacheKey, JSON.stringify({ ts: Date.now(), items: merged }));
          } catch(e) {}
        }
        renderHavensOnMap();
        updateTelemetry();
        if (lastRoutes.length === 0) renderNearestSafeHavensPreview();
        if (callback) callback(safeHavensCache);
      });
    }

    function tryEndpoint(idx) {
      if (idx >= OVERPASS_ENDPOINTS.length) {
        fetchHavensFromNominatim();
        return;
      }
      var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      var tId = ctrl ? setTimeout(function() { ctrl.abort(); }, 4500) : null;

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
            name: tags.name || ((HAVEN_META[am] && HAVEN_META[am].label) || 'Safe Haven'),
            opening_hours: tags.opening_hours || ''
          });
        });
        safeHavensCache = items;
        try {
          sessionStorage.setItem(cacheKey, JSON.stringify({ ts: Date.now(), items: items }));
        } catch(e) {}
        renderHavensOnMap();
        updateTelemetry();
        if (lastRoutes.length === 0) renderNearestSafeHavensPreview();
        if (callback) callback(items);
      })
      .catch(function() {
        if (tId) clearTimeout(tId);
        tryEndpoint(idx + 1);
      });
    }

    tryEndpoint(0);
  }

  function fetchReports(callback) {
    var localList = loadLocalReports();
    var base = getBaseUrl();
    if (!base || !navigator.onLine) {
      reportsCache = localList;
      renderHazardsOnMap();
      renderReportsList();
      updateTelemetry();
      if (callback) callback(reportsCache);
      return;
    }

    fetch(base + '/api/safety-reports?lat=' + encodeURIComponent(currentLat) + '&lng=' + encodeURIComponent(currentLng) + '&radius_km=25')
      .then(function(r) { return r.json(); })
      .then(function(json) {
        if (json && json.ok && Array.isArray(json.data)) {
          var remoteIds = {};
          json.data.forEach(function(item) { remoteIds[String(item.id)] = true; });
          var merged = json.data.slice();
          localList.forEach(function(item) {
            if (String(item.id).indexOf('local_') === 0 && !remoteIds[String(item.id)]) {
              merged.unshift(item);
            }
          });
          reportsCache = merged;
        } else {
          reportsCache = localList;
        }
        renderHazardsOnMap();
        renderReportsList();
        updateTelemetry();
        if (callback) callback(reportsCache);
      })
      .catch(function() {
        reportsCache = localList;
        renderHazardsOnMap();
        renderReportsList();
        updateTelemetry();
        if (callback) callback(reportsCache);
      });
  }

  function computeAreaScore() {
    var nearbyHazards = 0;
    var nearbySafe = 0;
    reportsCache.forEach(function(r) {
      var d = haversineMeters(currentLat, currentLng, r.lat, r.lng);
      if (d <= 2500) {
        if (r.category === 'safe_hub') nearbySafe++;
        else nearbyHazards += Math.max(1, (r.severity || 3) - 1);
      }
    });
    var havenBonus = Math.min(20, safeHavensCache.length * 1.5);
    var baseScore = 76 + havenBonus + (nearbySafe * 4) - (nearbyHazards * 6) - (timeMode === 'night' ? 8 : 0);
    return Math.max(20, Math.min(98, Math.round(baseScore)));
  }

  function updateTelemetry() {
    var score = computeAreaScore();
    var gradeEl = document.getElementById('sr-stat-grade');
    var havensEl = document.getElementById('sr-stat-havens');
    var repEl = document.getElementById('sr-stat-reports');
    var homeBadge = document.getElementById('home-area-safety-badge');

    var activeHazards = reportsCache.filter(function(r) { return r.category !== 'safe_hub'; }).length;

    if (gradeEl) {
      gradeEl.textContent = score + '/100';
      gradeEl.style.color = score >= 75 ? '#059669' : (score >= 55 ? '#D97706' : '#DC2626');
    }
    if (havensEl) havensEl.textContent = String(safeHavensCache.length);
    if (repEl) repEl.textContent = String(activeHazards);

    if (homeBadge) {
      var tierLabel = score >= 75 ? 'Safe' : (score >= 55 ? 'Moderate' : 'Caution');
      homeBadge.textContent = score + '/100 • ' + tierLabel;
      homeBadge.style.background = score >= 75 ? '#DCFCE7' : (score >= 55 ? '#FEF3C7' : '#FEE2E2');
      homeBadge.style.color = score >= 75 ? '#166534' : (score >= 55 ? '#92400E' : '#991B1B');
    }
  }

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
          SafeHer.toast('Pinned spot on map. Review street & submit report.');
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
      coordText.textContent = 'Resolving street at ' + lat.toFixed(5) + ', ' + lng.toFixed(5) + '...';
    }
    fetch('https://nominatim.openstreetmap.org/reverse?format=json&lat=' + lat + '&lon=' + lng + '&zoom=17')
      .then(function(r) { return r.json(); })
      .then(function(data) {
        var addr = (data && data.address) || {};
        var street = addr.road || addr.pedestrian || addr.suburb || addr.neighbourhood || '';
        var area = addr.suburb || addr.city_district || addr.town || addr.city || '';
        var label = [street, area].filter(Boolean).join(', ') || (data && data.display_name ? data.display_name.split(',').slice(0, 2).join(', ') : '');
        if (areaInput && label) areaInput.value = label;
        if (coordText) coordText.textContent = (label ? (label + ' • ') : '') + lat.toFixed(5) + ', ' + lng.toFixed(5);
      })
      .catch(function() {
        if (coordText) coordText.textContent = 'Pinned: ' + lat.toFixed(5) + ', ' + lng.toFixed(5);
      });
  }

  function updatePickedPin() {
    if (!mapInstance || pickedLat === null || pickedLng === null) return;
    if (pickPinMarker) {
      pickPinMarker.setLatLng([pickedLat, pickedLng]);
    } else {
      pickPinMarker = L.marker([pickedLat, pickedLng]).addTo(mapInstance);
    }
    pickPinMarker.bindPopup('<b>Selected Location</b>').openPopup();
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
        '<div style="font-family:inherit;min-width:140px;">' +
          '<div style="font-size:10px;font-weight:800;color:' + meta.color + ';">' + escapeHtml(meta.label.toUpperCase()) + '</div>' +
          '<div style="font-size:12px;font-weight:700;color:#111827;margin-top:2px;">' + escapeHtml(h.name) + '</div>' +
          '<div style="font-size:11px;color:#4B5563;margin-top:2px;">' + dist + 'm away' + (h.opening_hours ? (' • ' + escapeHtml(h.opening_hours)) : '') + '</div>' +
        '</div>'
      );
    });
  }

  function renderHazardsOnMap() {
    if (!hazardLayer || typeof L === 'undefined') return;
    hazardLayer.clearLayers();

    reportsCache.forEach(function(rep) {
      var meta = CATEGORY_META[rep.category] || CATEGORY_META.harassment;
      var radius = rep.category === 'safe_hub' ? 120 : (95 + (rep.severity || 3) * 24);

      var circle = L.circle([rep.lat, rep.lng], {
        radius: radius,
        color: meta.color,
        weight: 1.5,
        fillColor: meta.color,
        fillOpacity: rep.category === 'safe_hub' ? 0.16 : 0.25
      }).addTo(hazardLayer);

      var popupHtml =
        '<div style="min-width:180px;font-family:inherit;">' +
          '<div style="font-weight:700;color:' + meta.color + ';font-size:11px;margin-bottom:2px;">' + escapeHtml(meta.label) + '</div>' +
          '<div style="font-weight:700;font-size:12px;color:#111827;">' + escapeHtml(rep.area_name || 'Reported Spot') + '</div>' +
          (rep.description ? '<div style="font-size:11px;color:#4B5563;margin:4px 0;">' + escapeHtml(rep.description) + '</div>' : '') +
          '<div style="font-size:10px;color:#6B7280;margin-bottom:6px;">Confirmations: <strong>' + (rep.confirmations || 1) + '</strong> • Severity: ' + (rep.severity || 3) + '/5</div>' +
          '<button type="button" onclick="SafeHer.safeRoutes.confirmReport(\'' + escapeHtml(String(rep.id)) + '\')" style="width:100%;padding:5px 8px;border:none;border-radius:6px;background:#111827;color:#FFFFFF;font-size:11px;font-weight:600;cursor:pointer;margin-bottom:4px;">👍 Confirm Report (+1)</button>' +
          '<button type="button" onclick="SafeHer.safeRoutes.escalateToFir(\'' + escapeHtml(String(rep.id)) + '\')" style="width:100%;padding:5px 8px;border:1px solid #9E1B32;border-radius:6px;background:#FFF0F3;color:#9E1B32;font-size:11px;font-weight:700;cursor:pointer;">📄 Draft Police / FIR Letter</button>' +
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
          '<p style="font-size:12px;font-weight:600;color:var(--text-dark);margin:0 0 4px;">No community incidents reported nearby yet</p>' +
          '<p style="font-size:11px;color:var(--text-gray);margin:0;">Tap anywhere on the map above to report street harassment, dark alleys, or unsafe stops.</p>' +
        '</div>';
      return;
    }

    var html = '';
    var shown = reportsCache.slice(0, 15);
    for (var i = 0; i < shown.length; i++) {
      var rep = shown[i];
      var meta = CATEGORY_META[rep.category] || CATEGORY_META.harassment;
      var distM = Math.round(haversineMeters(currentLat, currentLng, rep.lat, rep.lng));
      var distLabel = distM < 1000 ? (distM + 'm away') : ((distM / 1000).toFixed(1) + ' km away');

      html +=
        '<div style="background:#FFFFFF;border:1px solid var(--border-color);border-left:4px solid ' + meta.color + ';border-radius:10px;padding:10px 12px;margin-bottom:8px;">' +
          '<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">' +
            '<div>' +
              '<div style="font-size:11px;font-weight:700;color:' + meta.color + ';">' + escapeHtml(meta.label) + '</div>' +
              '<div style="font-size:13px;font-weight:700;color:var(--text-dark);margin-top:2px;">' + escapeHtml(rep.area_name || 'Reported Area') + '</div>' +
            '</div>' +
            '<span style="font-size:10px;font-weight:600;background:#F3F4F6;color:#374151;padding:2px 7px;border-radius:10px;white-space:nowrap;">' + escapeHtml(distLabel) + '</span>' +
          '</div>' +
          (rep.description ? '<p style="font-size:12px;color:var(--text-gray);margin:5px 0 6px;line-height:1.4;">' + escapeHtml(rep.description) + '</p>' : '') +
          '<div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;font-size:11px;color:#6B7280;margin-top:6px;">' +
            '<span>Severity ' + (rep.severity || 3) + '/5 • ' + (rep.is_anonymous ? 'Anonymous' : 'Verified') + '</span>' +
            '<div style="display:flex;gap:6px;">' +
              '<button type="button" onclick="SafeHer.safeRoutes.confirmReport(\'' + escapeHtml(String(rep.id)) + '\')" style="background:#F3F4F6;color:#111827;border:1px solid #D1D5DB;border-radius:8px;padding:3px 8px;font-size:11px;font-weight:700;cursor:pointer;">👍 ' + (rep.confirmations || 1) + '</button>' +
              '<button type="button" onclick="SafeHer.safeRoutes.escalateToFir(\'' + escapeHtml(String(rep.id)) + '\')" style="background:#FFF0F3;color:var(--crimson);border:1px solid #F3C2CE;border-radius:8px;padding:3px 8px;font-size:11px;font-weight:700;cursor:pointer;">Draft FIR</button>' +
            '</div>' +
          '</div>' +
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

    var meta = CATEGORY_META[rep.category] || CATEGORY_META.harassment;
    SafeHer.router.go('complaint-letter');
    setTimeout(function() {
      var typeEl = document.getElementById('complaint-incident-type');
      var placeEl = document.getElementById('complaint-place');
      var descEl = document.getElementById('complaint-description');
      if (typeEl) typeEl.value = meta.complaintType || 'street';
      if (placeEl) placeEl.value = (rep.area_name || 'Location') + ' (GPS: ' + Number(rep.lat).toFixed(5) + ', ' + Number(rep.lng).toFixed(5) + ')';
      if (descEl) descEl.value = (rep.description || meta.label + ' incident reported via SafeHer community safety network.');
      if (SafeHer.helpRights && SafeHer.helpRights.updateComplaintPreview) {
        SafeHer.helpRights.updateComplaintPreview();
      }
      SafeHer.toast('Pre-filled official complaint letter from report!');
    }, 120);
  }

  function submitReport() {
    var catEl = document.getElementById('sr-report-category');
    var areaEl = document.getElementById('sr-report-area');
    var descEl = document.getElementById('sr-report-desc');
    var sevEl = document.getElementById('sr-report-severity');
    var anonEl = document.getElementById('sr-report-anon');

    var lat = pickedLat !== null ? pickedLat : currentLat;
    var lng = pickedLng !== null ? pickedLng : currentLng;
    var category = catEl ? catEl.value : 'harassment';
    var areaName = areaEl ? areaEl.value.trim() : '';
    var desc = descEl ? descEl.value.trim() : '';
    var severity = sevEl ? parseInt(sevEl.value, 10) : 4;
    var isAnon = anonEl ? !!anonEl.checked : true;

    if (!areaName) {
      SafeHer.toast('Tap the map or enter a street / landmark name');
      return;
    }

    var newReport = {
      id: 'local_' + Date.now(),
      lat: lat,
      lng: lng,
      area_name: areaName,
      category: category,
      severity: severity || 3,
      description: desc,
      is_anonymous: isAnon ? 1 : 0,
      time_of_day: timeMode,
      confirmations: 1
    };

    var base = getBaseUrl();
    var headers = { 'Content-Type': 'application/json' };
    var token = (SafeHer.api && SafeHer.api.getToken) ? SafeHer.api.getToken() : null;
    if (token) headers['Authorization'] = 'Bearer ' + token;

    if (base && navigator.onLine) {
      fetch(base + '/api/safety-reports', {
        method: 'POST',
        headers: headers,
        body: JSON.stringify(newReport)
      })
      .then(function(r) { return r.json(); })
      .then(function(json) {
        if (json && json.ok && json.data) {
          reportsCache.unshift(json.data);
        } else {
          reportsCache.unshift(newReport);
        }
        saveLocalReports(reportsCache);
        afterReportSaved(areaEl, descEl);
      })
      .catch(function() {
        reportsCache.unshift(newReport);
        saveLocalReports(reportsCache);
        afterReportSaved(areaEl, descEl);
      });
    } else {
      reportsCache.unshift(newReport);
      saveLocalReports(reportsCache);
      afterReportSaved(areaEl, descEl);
    }
  }

  function afterReportSaved(areaEl, descEl) {
    if (areaEl) areaEl.value = '';
    if (descEl) descEl.value = '';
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
    SafeHer.toast('Incident logged & Safe Route engine updated!');
  }

  function confirmReport(reportId) {
    for (var i = 0; i < reportsCache.length; i++) {
      if (String(reportsCache[i].id) === String(reportId)) {
        reportsCache[i].confirmations = (reportsCache[i].confirmations || 1) + 1;
        break;
      }
    }
    saveLocalReports(reportsCache);
    renderHazardsOnMap();
    renderReportsList();
    updateTelemetry();
    if (lastDestination) {
      queryRealOsrmRoutes(lastDestination.lat, lastDestination.lng, lastDestination.name);
    }
    SafeHer.toast('Report confirmed (+1). Safety weights updated.');

    var base = getBaseUrl();
    if (base && navigator.onLine && /^\d+$/.test(String(reportId))) {
      fetch(base + '/api/safety-reports/' + reportId + '/confirm', { method: 'POST' }).catch(function() {});
    }
    if (mapInstance) mapInstance.closePopup();
  }

  // ─── Real Multi-Factor Route Scoring ──────────────────────
  function extractRoadStats(osrmRoute, profile) {
    var legs = osrmRoute.legs || [];
    var roadNames = [];
    var narrowSteps = 0;
    var totalSteps = 0;

    legs.forEach(function(leg) {
      (leg.steps || []).forEach(function(st) {
        totalSteps++;
        var name = (st.name || '').trim();
        if (name && roadNames.indexOf(name) === -1 && roadNames.length < 3) {
          roadNames.push(name);
        }
        var mode = (st.mode || '').toLowerCase();
        var ref = (st.ref || '').trim();
        // Foot shortcuts without street names/refs or service paths carry higher night isolation risk
        if (profile === 'foot' && (!name || /alley|path|footway|lane/i.test(name) || mode === 'walking' && !ref)) {
          if (!name) narrowSteps++;
        }
      });
    });

    var viaText = roadNames.length > 0 ? ('via ' + roadNames.join(' → ')) : (profile === 'driving' ? 'Main Arterial Road' : 'Pedestrian Path');
    var narrowRatio = totalSteps > 0 ? (narrowSteps / totalSteps) : 0;
    return { viaText: viaText, narrowRatio: narrowRatio, isMainRoad: profile === 'driving' };
  }

  function scoreRealRoute(rt) {
    var isNight = (timeMode === 'night');
    var pts = rt.points || [];
    var step = Math.max(1, Math.floor(pts.length / 60));

    // 1. Real OpenStreetMap Safe Havens within 300m of this route
    var nearbyHavens = [];
    var seenHavenIds = {};
    safeHavensCache.forEach(function(h) {
      if (seenHavenIds[h.id]) return;
      for (var i = 0; i < pts.length; i += step) {
        if (haversineMeters(pts[i][0], pts[i][1], h.lat, h.lng) <= 300) {
          seenHavenIds[h.id] = true;
          nearbyHavens.push(h);
          break;
        }
      }
    });

    // 2. Real Community Harassment & Hazard Reports within 250m of this route
    var hazardHits = [];
    var hazardPenalty = 0;
    var safeHubBonus = 0;
    reportsCache.forEach(function(rep) {
      var minDist = Infinity;
      for (var i = 0; i < pts.length; i += step) {
        var d = haversineMeters(pts[i][0], pts[i][1], rep.lat, rep.lng);
        if (d < minDist) minDist = d;
      }
      if (minDist <= 280) {
        var weight = Math.min(2.5, 1 + ((rep.confirmations || 1) - 1) * 0.25);
        var prox = minDist <= 140 ? 1.0 : 0.55;
        if (rep.category === 'safe_hub') {
          safeHubBonus += 6 * prox;
        } else {
          var nightMult = (isNight && (rep.category === 'poor_lighting' || rep.category === 'isolated' || rep.category === 'harassment')) ? 1.35 : 1.0;
          hazardPenalty += (rep.severity || 3) * 6 * weight * prox * nightMult;
          hazardHits.push(rep.area_name || rep.category);
        }
      }
    });

    // 3. Road Infrastructure & Lighting Score
    var havenBonus = Math.min(22, nearbyHavens.length * 4);
    var roadLightingScore = rt.isMainRoad ? (isNight ? 14 : 8) : (isNight ? -Math.round(8 + rt.narrowRatio * 14) : -Math.round(rt.narrowRatio * 6));

    var rawScore = Math.max(18, Math.min(98, Math.round(70 + havenBonus + safeHubBonus + roadLightingScore - hazardPenalty)));
    var tier = rawScore >= 75 ? 'Safe' : (rawScore >= 52 ? 'Moderate' : 'Caution');

    return {
      score: rawScore,
      tier: tier,
      havensCount: nearbyHavens.length,
      hazardsCount: hazardHits.length,
      hazardHits: hazardHits,
      lightingLabel: rt.isMainRoad ? 'Well-lit main arterial road' : (rt.narrowRatio > 0.35 ? 'Includes narrow/unlit lanes' : 'Mixed residential streets')
    };
  }

  function findSafeRoutes() {
    var input = document.getElementById('sr-dest-input');
    var query = input ? input.value.trim() : '';
    var resultsEl = document.getElementById('sr-routes-results');

    if (!query) {
      SafeHer.toast('Enter a destination street or landmark');
      return;
    }

    if (resultsEl) {
      resultsEl.innerHTML = '<div style="font-size:12px;color:var(--text-gray);padding:14px;text-align:center;">Querying OSRM street networks &amp; OpenStreetMap safety infrastructure...</div>';
    }

    var viewbox = (currentLng - 0.15) + ',' + (currentLat + 0.15) + ',' + (currentLng + 0.15) + ',' + (currentLat - 0.15);
    var nomUrl = 'https://nominatim.openstreetmap.org/search?format=json&limit=1&viewbox=' + encodeURIComponent(viewbox) + '&q=' + encodeURIComponent(query);

    fetch(nomUrl)
      .then(function(r) { return r.json(); })
      .then(function(places) {
        if (!places || places.length === 0) {
          if (resultsEl) {
            resultsEl.innerHTML = '<div style="background:#FFF5F5;border:1px solid #FECACA;border-radius:10px;padding:12px;font-size:12px;color:#991B1B;">Could not find "' + escapeHtml(query) + '" on OpenStreetMap. Try including your city name (e.g., "Indiranagar, Bengaluru").</div>';
          }
          return;
        }
        var destLat = parseFloat(places[0].lat);
        var destLng = parseFloat(places[0].lon);
        var destName = places[0].display_name.split(',').slice(0, 2).join(', ');
        lastDestination = { lat: destLat, lng: destLng, name: destName };

        // Refresh Overpass safe havens along the midpoint so route scoring has live OSM data
        var midLat = (currentLat + destLat) / 2;
        var midLng = (currentLng + destLng) / 2;
        var spanM = Math.min(5000, Math.max(2000, Math.round(haversineMeters(currentLat, currentLng, destLat, destLng) * 0.7)));
        fetchSafeHavens(midLat, midLng, spanM, function() {
          queryRealOsrmRoutes(destLat, destLng, destName);
        });
      })
      .catch(function() {
        if (resultsEl) {
          resultsEl.innerHTML = '<div style="background:#FFF5F5;border:1px solid #FECACA;border-radius:10px;padding:12px;font-size:12px;color:#991B1B;">Unable to reach OpenStreetMap geocoding service right now. Check internet connection.</div>';
        }
      });
  }

  function queryRealOsrmRoutes(destLat, destLng, destName) {
    var footUrl = 'https://router.project-osrm.org/route/v1/foot/' +
      currentLng + ',' + currentLat + ';' + destLng + ',' + destLat +
      '?alternatives=true&steps=true&overview=full&geometries=geojson';

    var roadUrl = 'https://router.project-osrm.org/route/v1/driving/' +
      currentLng + ',' + currentLat + ';' + destLng + ',' + destLat +
      '?alternatives=true&steps=true&overview=full&geometries=geojson';

    Promise.all([
      fetch(footUrl).then(function(r) { return r.json(); }).catch(function() { return null; }),
      fetch(roadUrl).then(function(r) { return r.json(); }).catch(function() { return null; })
    ]).then(function(responses) {
      var candidates = [];
      var seenSignatures = {};

      function addRoutesFromOsrm(res, profile) {
        if (!res || !res.routes) return;
        res.routes.forEach(function(rt) {
          var pts = (rt.geometry && rt.geometry.coordinates || []).map(function(c) { return [c[1], c[0]]; });
          if (pts.length < 2) return;
          // Deduplicate nearly identical routes by mid-point + distance bucket
          var mid = pts[Math.floor(pts.length / 2)];
          var sig = Math.round(rt.distance / 80) + '_' + mid[0].toFixed(3) + '_' + mid[1].toFixed(3);
          if (seenSignatures[sig]) return;
          seenSignatures[sig] = true;

          var stats = extractRoadStats(rt, profile);
          // Walking time on main roads at 5 km/h (1.39 m/s) if profile is driving so ETA is honest for pedestrians
          var walkDuration = profile === 'driving' ? Math.round(rt.distance / 1.35) : rt.duration;
          candidates.push({
            profile: profile,
            points: pts,
            distance_m: rt.distance || 0,
            duration_s: walkDuration,
            viaText: stats.viaText,
            narrowRatio: stats.narrowRatio,
            isMainRoad: stats.isMainRoad
          });
        });
      }

      addRoutesFromOsrm(responses[1], 'driving'); // Main lit arterial roads
      addRoutesFromOsrm(responses[0], 'foot');    // Shortest pedestrian paths

      if (candidates.length === 0) {
        var el = document.getElementById('sr-routes-results');
        if (el) el.innerHTML = '<div style="padding:12px;font-size:12px;color:#991B1B;background:#FFF5F5;border-radius:10px;">No road route found between these coordinates via OSRM.</div>';
        return;
      }

      renderScoredRoutes(candidates.slice(0, 3), destLat, destLng, destName);
    });
  }

  function renderScoredRoutes(candidates, destLat, destLng, destName) {
    lastRoutes = candidates.map(function(rt, idx) {
      var analysis = scoreRealRoute(rt);
      return {
        index: idx,
        points: rt.points,
        distance_m: rt.distance_m,
        duration_s: rt.duration_s,
        viaText: rt.viaText,
        isMainRoad: rt.isMainRoad,
        score: analysis.score,
        tier: analysis.tier,
        havensCount: analysis.havensCount,
        hazardsCount: analysis.hazardsCount,
        hazardHits: analysis.hazardHits,
        lightingLabel: analysis.lightingLabel,
        destLat: destLat,
        destLng: destLng,
        destName: destName
      };
    });

    lastRoutes.sort(function(a, b) { return b.score - a.score; });

    if (routeLayer && typeof L !== 'undefined') {
      routeLayer.clearLayers();
      var allLatLngs = [];

      for (var i = lastRoutes.length - 1; i >= 0; i--) {
        var r = lastRoutes[i];
        var isSafest = (i === 0);
        var color = isSafest ? '#16A34A' : (r.score >= 55 ? '#D97706' : '#DC2626');
        var line = L.polyline(r.points, {
          color: color,
          weight: isSafest ? 6 : 4,
          opacity: isSafest ? 0.95 : 0.72,
          dashArray: isSafest ? null : '8, 8'
        }).addTo(routeLayer);
        line.bindPopup((isSafest ? '🛡️ Recommended Safest Route' : '⚠️ Alternate Route') + '<br><b>' + escapeHtml(r.viaText) + '</b><br>Score: ' + r.score + '/100');
        allLatLngs = allLatLngs.concat(r.points);
      }

      L.marker([destLat, destLng]).addTo(routeLayer).bindPopup('<b>Destination:</b> ' + escapeHtml(destName));
      if (allLatLngs.length > 0 && mapInstance) {
        mapInstance.fitBounds(L.latLngBounds(allLatLngs), { padding: [28, 28] });
      }
    }

    var resultsEl = document.getElementById('sr-routes-results');
    if (!resultsEl) return;

    var html = '';
    lastRoutes.forEach(function(r, idx) {
      var isSafest = (idx === 0);
      var badgeBg = r.score >= 75 ? '#DCFCE7' : (r.score >= 52 ? '#FEF3C7' : '#FEE2E2');
      var badgeColor = r.score >= 75 ? '#166534' : (r.score >= 52 ? '#92400E' : '#991B1B');
      var km = (r.distance_m / 1000).toFixed(2);
      var mins = Math.max(1, Math.round(r.duration_s / 60));
      var gmapsUrl = 'https://www.google.com/maps/dir/?api=1&origin=' + currentLat + ',' + currentLng + '&destination=' + destLat + ',' + destLng + '&travelmode=' + (r.isMainRoad ? 'driving' : 'walking');

      html +=
        '<div style="background:#FFFFFF;border:1.5px solid ' + (isSafest ? '#86EFAC' : '#E5E7EB') + ';border-radius:12px;padding:12px;margin-bottom:10px;">' +
          '<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;margin-bottom:4px;">' +
            '<div>' +
              '<div style="font-size:13px;font-weight:800;color:#111827;">' + (isSafest ? '🛡️ Safest Recommended' : '⚠️ Alternate Path') + ' (' + km + ' km • ~' + mins + 'm)</div>' +
              '<div style="font-size:11px;font-weight:600;color:#4B5563;margin-top:2px;">' + escapeHtml(r.viaText) + '</div>' +
            '</div>' +
            '<span style="background:' + badgeBg + ';color:' + badgeColor + ';font-size:11px;font-weight:800;padding:3px 9px;border-radius:12px;white-space:nowrap;">' + r.score + '/100</span>' +
          '</div>' +
          '<div style="display:flex;flex-direction:column;gap:3px;font-size:11px;color:#374151;background:#F9FAFB;border-radius:8px;padding:8px;margin:8px 0;">' +
            '<div>💡 <strong>Road &amp; Lighting:</strong> ' + escapeHtml(r.lightingLabel) + '</div>' +
            '<div>🛡️ <strong>OSM Safe Havens:</strong> ' + r.havensCount + ' police/hospitals/24h shops along route</div>' +
            '<div>⚠️ <strong>Community Incidents:</strong> ' + (r.hazardsCount > 0 ? (r.hazardsCount + ' flagged (' + escapeHtml(r.hazardHits.slice(0, 2).join(', ')) + ')') : '0 harassment alerts nearby') + '</div>' +
          '</div>' +
          (isSafest ? '<div style="display:flex;gap:8px;">' +
            '<a href="' + escapeHtml(gmapsUrl) + '" target="_blank" rel="noopener noreferrer" class="btn btn-primary" style="flex:1;height:34px;min-height:34px;font-size:12px;text-decoration:none;background:#16A34A;border-color:#16A34A;">Start Navigation</a>' +
            '<button type="button" onclick="SafeHer.safeRoutes.launchEscortOnRoute()" class="btn btn-outline" style="flex:1;height:34px;min-height:34px;font-size:12px;">Track Escort</button>' +
          '</div>' : '') +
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
      resultsEl.innerHTML =
        '<div style="background:#FFFFFF;border:1px solid var(--border-color);border-radius:12px;padding:12px;font-size:12px;color:var(--text-gray);text-align:center;">' +
          'Enter any destination above to compare safest vs. shortest walking routes.' +
        '</div>';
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
      // Prioritize police/hospital first within similar range, then distance
      var aPri = (a.amenity === 'police' || a.amenity === 'hospital') ? 0 : 300;
      var bPri = (b.amenity === 'police' || b.amenity === 'hospital') ? 0 : 300;
      return (a.dist + aPri) - (b.dist + bPri);
    }).slice(0, 4);

    var html = '<p style="font-size:11px;font-weight:700;color:var(--text-gray);text-transform:uppercase;margin:4px 0 8px;">Tap a Nearby Safe Haven to Route Safely</p>';
    sortedPreviewHavens.forEach(function(h, idx) {
      var meta = HAVEN_META[h.amenity] || HAVEN_META.police;
      var distTxt = h.dist < 1000 ? (h.dist + ' m') : ((h.dist / 1000).toFixed(1) + ' km');
      html +=
        '<div style="background:#FFFFFF;border:1px solid var(--border-color);border-radius:10px;padding:10px 12px;margin-bottom:8px;display:flex;align-items:center;justify-content:space-between;gap:10px;">' +
          '<div style="min-width:0;flex:1;">' +
            '<div style="font-size:10px;font-weight:800;color:' + meta.color + ';">' + escapeHtml(meta.label.toUpperCase()) + ' • ' + distTxt + '</div>' +
            '<div style="font-size:13px;font-weight:700;color:var(--text-dark);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">' + escapeHtml(h.name) + '</div>' +
          '</div>' +
          '<button type="button" onclick="SafeHer.safeRoutes.routeToHaven(' + idx + ')" class="btn btn-outline" style="height:32px;min-height:32px;padding:0 10px;font-size:11px;border-color:var(--crimson);color:var(--crimson);white-space:nowrap;">Safe Route</button>' +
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
      resultsEl.innerHTML = '<div style="font-size:12px;color:var(--text-gray);padding:14px;text-align:center;">Calculating safest lit route to ' + escapeHtml(h.name) + '...</div>';
    }
    queryRealOsrmRoutes(h.lat, h.lng, h.name);
  }

  function quickCategory(cat, sev) {
    var catEl = document.getElementById('sr-report-category');
    var sevEl = document.getElementById('sr-report-severity');
    if (catEl) catEl.value = cat;
    if (sevEl && sev) sevEl.value = String(sev);
    if (pickedLat === null) {
      useCurrentLocationForReport();
    }
  }

  function launchEscortOnRoute() {
    if (SafeHer.escort && SafeHer.escort.open) {
      SafeHer.escort.open();
    } else {
      SafeHer.router.go('escort');
    }
    SafeHer.toast('Opening Walk Escort Mode');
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

    if (selectedMode === 'report' && pickedLat === null) {
      var areaInput = document.getElementById('sr-report-area');
      if (areaInput && !areaInput.value.trim()) {
        reverseGeocodeSpot(currentLat, currentLng);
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
    findSafeRoutes: findSafeRoutes,
    routeToHaven: routeToHaven,
    quickCategory: quickCategory,
    submitReport: submitReport,
    confirmReport: confirmReport,
    escalateToFir: escalateToFir,
    useCurrentLocationForReport: useCurrentLocationForReport,
    launchEscortOnRoute: launchEscortOnRoute
  };
})();
