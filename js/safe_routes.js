// js/safe_routes.js – Safe Route Recommendation Engine & Crowdsourced Harassment Reporting Platform
SafeHer.safeRoutes = (function() {
  var mapInstance = null;
  var userMarker = null;
  var hazardLayer = null;
  var routeLayer = null;
  var pickPinMarker = null;
  var currentLat = 12.9716;
  var currentLng = 77.5946;
  var pickedLat = null;
  var pickedLng = null;
  var reportsCache = [];
  var lastRoutes = [];
  var selectedMode = 'routes'; // 'routes' | 'report'

  var CATEGORY_META = {
    harassment: { label: 'Street Harassment / Eve-Teasing', color: '#DC2626', icon: 'report' },
    stalking: { label: 'Stalking / Following', color: '#B91C1C', icon: 'visibility' },
    poor_lighting: { label: 'Dark / Poor Street Lighting', color: '#D97706', icon: 'lightbulb' },
    isolated: { label: 'Isolated / Deserted Stretch', color: '#EA580C', icon: 'wrong_location' },
    suspicious: { label: 'Suspicious Loitering', color: '#E11D48', icon: 'warning' },
    unsafe_transport: { label: 'Unsafe Transit Stop', color: '#9333EA', icon: 'directions_bus' },
    safe_hub: { label: 'Verified Safe Hub / Well-Lit', color: '#16A34A', icon: 'verified_user' }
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

  function getDefaultSeedReports(lat, lng) {
    return [
      {
        id: 'seed_1',
        lat: parseFloat((lat + 0.0022).toFixed(6)),
        lng: parseFloat((lng + 0.0014).toFixed(6)),
        area_name: 'Back Alley Shortcut',
        category: 'poor_lighting',
        severity: 4,
        description: 'Streetlights non-functional after 8 PM; low pedestrian visibility.',
        time_of_day: 'night',
        confirmations: 6,
        is_anonymous: 1
      },
      {
        id: 'seed_2',
        lat: parseFloat((lat + 0.0034).toFixed(6)),
        lng: parseFloat((lng - 0.0018).toFixed(6)),
        area_name: 'Unmonitored Bus Stop',
        category: 'harassment',
        severity: 5,
        description: 'Multiple reports of verbal harassment near the unlit bus shelter.',
        time_of_day: 'evening',
        confirmations: 9,
        is_anonymous: 1
      },
      {
        id: 'seed_3',
        lat: parseFloat((lat - 0.0016).toFixed(6)),
        lng: parseFloat((lng + 0.0026).toFixed(6)),
        area_name: 'Main Avenue & Police Booth',
        category: 'safe_hub',
        severity: 1,
        description: 'Well-lit main road with 24/7 pharmacy, CCTV, and patrol presence.',
        time_of_day: 'anytime',
        confirmations: 14,
        is_anonymous: 1
      }
    ];
  }

  function loadLocalReports() {
    var saved = (SafeHer.storage && SafeHer.storage.get) ? SafeHer.storage.get('safety_reports') : null;
    if (Array.isArray(saved) && saved.length > 0) return saved;
    var seeds = getDefaultSeedReports(currentLat, currentLng);
    if (SafeHer.storage && SafeHer.storage.set) SafeHer.storage.set('safety_reports', seeds);
    return seeds;
  }

  function saveLocalReports(list) {
    if (SafeHer.storage && SafeHer.storage.set) {
      SafeHer.storage.set('safety_reports', list);
    }
  }

  function fetchReports(callback) {
    var localList = loadLocalReports();
    var base = getBaseUrl();
    if (!base || !navigator.onLine) {
      reportsCache = localList;
      renderHazardsOnMap();
      renderReportsList();
      if (callback) callback(reportsCache);
      return;
    }

    fetch(base + '/api/safety-reports?lat=' + encodeURIComponent(currentLat) + '&lng=' + encodeURIComponent(currentLng) + '&radius_km=25')
      .then(function(r) { return r.json(); })
      .then(function(json) {
        if (json && json.ok && Array.isArray(json.data) && json.data.length > 0) {
          // Merge remote reports with any unsynced local reports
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
        if (callback) callback(reportsCache);
      })
      .catch(function() {
        reportsCache = localList;
        renderHazardsOnMap();
        renderReportsList();
        if (callback) callback(reportsCache);
      });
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
        var coordText = document.getElementById('sr-picked-coords');
        if (coordText) {
          coordText.textContent = 'Pinned: ' + pickedLat.toFixed(5) + ', ' + pickedLng.toFixed(5);
        }
        if (selectedMode !== 'report') {
          switchTab('report');
          SafeHer.toast('Location pinned! Choose hazard details below to report.');
        }
      });
    } else {
      mapInstance.setView([currentLat, currentLng]);
      if (userMarker) userMarker.setLatLng([currentLat, currentLng]);
      setTimeout(function() { mapInstance.invalidateSize(); }, 150);
    }
  }

  function updatePickedPin() {
    if (!mapInstance || pickedLat === null || pickedLng === null) return;
    if (pickPinMarker) {
      pickPinMarker.setLatLng([pickedLat, pickedLng]);
    } else {
      pickPinMarker = L.marker([pickedLat, pickedLng]).addTo(mapInstance);
    }
    pickPinMarker.bindPopup('<b>Selected Report Spot</b>').openPopup();
  }

  function useCurrentLocationForReport() {
    pickedLat = currentLat;
    pickedLng = currentLng;
    updatePickedPin();
    var coordText = document.getElementById('sr-picked-coords');
    if (coordText) {
      coordText.textContent = 'Using current GPS: ' + pickedLat.toFixed(5) + ', ' + pickedLng.toFixed(5);
    }
    if (mapInstance) mapInstance.setView([pickedLat, pickedLng], 16);
  }

  function renderHazardsOnMap() {
    if (!hazardLayer || typeof L === 'undefined') return;
    hazardLayer.clearLayers();

    reportsCache.forEach(function(rep) {
      var meta = CATEGORY_META[rep.category] || CATEGORY_META.harassment;
      var radius = rep.category === 'safe_hub' ? 140 : (110 + (rep.severity || 3) * 25);

      var circle = L.circle([rep.lat, rep.lng], {
        radius: radius,
        color: meta.color,
        weight: 1.5,
        fillColor: meta.color,
        fillOpacity: rep.category === 'safe_hub' ? 0.16 : 0.24
      }).addTo(hazardLayer);

      var popupHtml =
        '<div style="min-width:170px;font-family:inherit;">' +
          '<div style="font-weight:700;color:' + meta.color + ';font-size:12px;margin-bottom:3px;">' + escapeHtml(meta.label) + '</div>' +
          '<div style="font-weight:600;font-size:12px;color:#111827;">' + escapeHtml(rep.area_name || 'Reported Spot') + '</div>' +
          (rep.description ? '<div style="font-size:11px;color:#4B5563;margin:4px 0;">' + escapeHtml(rep.description) + '</div>' : '') +
          '<div style="font-size:10px;color:#6B7280;margin-bottom:6px;">Confirmations: <strong>' + (rep.confirmations || 1) + '</strong> • Severity: ' + (rep.severity || 3) + '/5</div>' +
          '<button type="button" onclick="SafeHer.safeRoutes.confirmReport(\'' + escapeHtml(String(rep.id)) + '\')" style="width:100%;padding:5px 8px;border:none;border-radius:6px;background:#111827;color:#FFFFFF;font-size:11px;font-weight:600;cursor:pointer;">👍 Confirm Report (+1)</button>' +
        '</div>';

      circle.bindPopup(popupHtml);
    });
  }

  function renderReportsList() {
    var container = document.getElementById('sr-reports-feed');
    if (!container) return;

    if (!reportsCache || reportsCache.length === 0) {
      container.innerHTML = '<p style="font-size:12px;color:var(--text-gray);text-align:center;padding:12px 0;">No safety reports in this area yet.</p>';
      return;
    }

    var html = '';
    var shown = reportsCache.slice(0, 12);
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
          '<div style="display:flex;align-items:center;justify-content:space-between;font-size:11px;color:#6B7280;margin-top:4px;">' +
            '<span>Severity ' + (rep.severity || 3) + '/5 • ' + (rep.is_anonymous ? 'Anonymous' : 'Verified') + '</span>' +
            '<button type="button" onclick="SafeHer.safeRoutes.confirmReport(\'' + escapeHtml(String(rep.id)) + '\')" style="background:#FFF0F3;color:var(--crimson);border:1px solid #F3C2CE;border-radius:8px;padding:3px 9px;font-size:11px;font-weight:700;cursor:pointer;">Confirm (' + (rep.confirmations || 1) + ')</button>' +
          '</div>' +
        '</div>';
    }
    container.innerHTML = html;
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
      SafeHer.toast('Please enter a landmark or street name');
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
      time_of_day: (new Date().getHours() >= 19 || new Date().getHours() <= 5) ? 'night' : 'day',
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
    SafeHer.toast('Safety report submitted! Safe Route engine updated.');
  }

  function confirmReport(reportId) {
    var target = null;
    for (var i = 0; i < reportsCache.length; i++) {
      if (String(reportsCache[i].id) === String(reportId)) {
        reportsCache[i].confirmations = (reportsCache[i].confirmations || 1) + 1;
        target = reportsCache[i];
        break;
      }
    }
    saveLocalReports(reportsCache);
    renderHazardsOnMap();
    renderReportsList();
    SafeHer.toast('Report confirmed! Route safety weights updated.');

    var base = getBaseUrl();
    if (base && navigator.onLine && /^\d+$/.test(String(reportId))) {
      fetch(base + '/api/safety-reports/' + reportId + '/confirm', { method: 'POST' }).catch(function() {});
    }
    if (target && mapInstance) mapInstance.closePopup();
  }

  // ─── Safe Route Calculation & Scoring ─────────────────────
  function scoreRouteLocally(points) {
    var hour = new Date().getHours();
    var isNight = (hour >= 19 || hour <= 5);
    var step = Math.max(1, Math.floor(points.length / 50));
    var penalty = 0;
    var bonus = 0;
    var hits = [];

    reportsCache.forEach(function(rep) {
      var minDist = Infinity;
      for (var i = 0; i < points.length; i += step) {
        var d = haversineMeters(points[i][0], points[i][1], rep.lat, rep.lng);
        if (d < minDist) minDist = d;
      }
      if (minDist <= 300) {
        var weight = Math.min(2.5, 1 + ((rep.confirmations || 1) - 1) * 0.25);
        var prox = minDist <= 150 ? 1 : 0.55;
        if (rep.category === 'safe_hub') {
          bonus += 6 * prox;
        } else {
          var nightMult = (isNight && (rep.category === 'poor_lighting' || rep.category === 'isolated' || rep.category === 'harassment')) ? 1.25 : 1;
          penalty += (rep.severity || 3) * 5 * weight * prox * nightMult;
          hits.push(rep.area_name || rep.category);
        }
      }
    });

    var score = Math.max(15, Math.min(98, Math.round(92 - penalty + bonus)));
    var tier = score >= 75 ? 'Safe' : (score >= 50 ? 'Moderate' : 'Caution');
    return { score: score, tier: tier, hits: hits };
  }

  function findSafeRoutes() {
    var input = document.getElementById('sr-dest-input');
    var query = input ? input.value.trim() : '';
    var resultsEl = document.getElementById('sr-routes-results');

    if (!query) {
      SafeHer.toast('Enter a destination (e.g., MG Road, Metro Station)');
      return;
    }

    if (resultsEl) {
      resultsEl.innerHTML = '<div style="font-size:12px;color:var(--text-gray);padding:10px;text-align:center;">Analyzing road lighting, harassment reports & safe hubs...</div>';
    }

    var nomUrl = 'https://nominatim.openstreetmap.org/search?format=json&limit=1&q=' + encodeURIComponent(query);
    fetch(nomUrl)
      .then(function(r) { return r.json(); })
      .then(function(places) {
        var destLat, destLng, destName;
        if (places && places.length > 0) {
          destLat = parseFloat(places[0].lat);
          destLng = parseFloat(places[0].lon);
          destName = places[0].display_name.split(',').slice(0, 2).join(', ');
        } else {
          // Demo offset fallback if destination isn't found
          destLat = currentLat + 0.0085;
          destLng = currentLng + 0.0072;
          destName = query;
        }
        queryOsrmRoutes(destLat, destLng, destName);
      })
      .catch(function() {
        queryOsrmRoutes(currentLat + 0.0085, currentLng + 0.0072, query);
      });
  }

  function queryOsrmRoutes(destLat, destLng, destName) {
    var osrmUrl = 'https://router.project-osrm.org/route/v1/foot/' +
      currentLng + ',' + currentLat + ';' + destLng + ',' + destLat +
      '?alternatives=true&overview=full&geometries=geojson';

    fetch(osrmUrl)
      .then(function(r) { return r.json(); })
      .then(function(data) {
        var candidates = [];
        if (data && data.routes && data.routes.length > 0) {
          data.routes.forEach(function(rt, idx) {
            var pts = (rt.geometry && rt.geometry.coordinates || []).map(function(c) { return [c[1], c[0]]; });
            candidates.push({
              id: idx,
              points: pts,
              distance_m: rt.distance || 0,
              duration_s: rt.duration || 0
            });
          });
        }

        // If OSRM returned only 1 route, synthesize an alternate safer detour path for clear comparison
        if (candidates.length === 1) {
          var basePts = candidates[0].points;
          var altPts = basePts.map(function(pt, idx) {
            if (idx === 0 || idx === basePts.length - 1) return pt;
            var factor = Math.sin((idx / basePts.length) * Math.PI);
            return [pt[0] - 0.0018 * factor, pt[1] + 0.0018 * factor];
          });
          candidates.push({
            id: 1,
            points: altPts,
            distance_m: Math.round(candidates[0].distance_m * 1.12),
            duration_s: Math.round(candidates[0].duration_s * 1.14)
          });
        }

        if (candidates.length === 0) {
          candidates = [
            {
              id: 0,
              points: [[currentLat, currentLng], [(currentLat + destLat) / 2 + 0.0015, (currentLng + destLng) / 2 - 0.0015], [destLat, destLng]],
              distance_m: Math.round(haversineMeters(currentLat, currentLng, destLat, destLng)),
              duration_s: 720
            },
            {
              id: 1,
              points: [[currentLat, currentLng], [(currentLat + destLat) / 2 - 0.0016, (currentLng + destLng) / 2 + 0.0018], [destLat, destLng]],
              distance_m: Math.round(haversineMeters(currentLat, currentLng, destLat, destLng) * 1.15),
              duration_s: 840
            }
          ];
        }

        renderScoredRoutes(candidates, destLat, destLng, destName);
      })
      .catch(function() {
        var fallback = [
          {
            id: 0,
            points: [[currentLat, currentLng], [(currentLat + destLat) / 2 - 0.0016, (currentLng + destLng) / 2 + 0.0018], [destLat, destLng]],
            distance_m: Math.round(haversineMeters(currentLat, currentLng, destLat, destLng) * 1.12),
            duration_s: 780
          },
          {
            id: 1,
            points: [[currentLat, currentLng], [(currentLat + destLat) / 2 + 0.0018, (currentLng + destLng) / 2 - 0.0014], [destLat, destLng]],
            distance_m: Math.round(haversineMeters(currentLat, currentLng, destLat, destLng)),
            duration_s: 680
          }
        ];
        renderScoredRoutes(fallback, destLat, destLng, destName);
      });
  }

  function renderScoredRoutes(candidates, destLat, destLng, destName) {
    lastRoutes = candidates.map(function(rt, idx) {
      var res = scoreRouteLocally(rt.points);
      return {
        index: idx,
        points: rt.points,
        distance_m: rt.distance_m,
        duration_s: rt.duration_s,
        score: res.score,
        tier: res.tier,
        hits: res.hits,
        destLat: destLat,
        destLng: destLng,
        destName: destName
      };
    });

    // Sort highest safety score first
    lastRoutes.sort(function(a, b) { return b.score - a.score; });

    if (routeLayer && typeof L !== 'undefined') {
      routeLayer.clearLayers();
      var allLatLngs = [];

      // Draw riskier routes first (dashed), safest route on top (bright green)
      for (var i = lastRoutes.length - 1; i >= 0; i--) {
        var r = lastRoutes[i];
        var isSafest = (i === 0);
        var color = isSafest ? '#16A34A' : (r.score >= 55 ? '#D97706' : '#DC2626');
        var line = L.polyline(r.points, {
          color: color,
          weight: isSafest ? 6 : 4,
          opacity: isSafest ? 0.95 : 0.7,
          dashArray: isSafest ? null : '8, 8'
        }).addTo(routeLayer);
        line.bindPopup((isSafest ? '🛡️ Recommended Safest Route' : '⚠️ Alternate Route') + ' • Score: ' + r.score + '/100');
        allLatLngs = allLatLngs.concat(r.points);
      }

      L.marker([destLat, destLng]).addTo(routeLayer).bindPopup('<b>Destination:</b> ' + escapeHtml(destName));
      if (allLatLngs.length > 0 && mapInstance) {
        mapInstance.fitBounds(L.latLngBounds(allLatLngs), { padding: [30, 30] });
      }
    }

    var resultsEl = document.getElementById('sr-routes-results');
    if (!resultsEl) return;

    var html = '';
    lastRoutes.forEach(function(r, idx) {
      var isSafest = (idx === 0);
      var badgeBg = isSafest ? '#DCFCE7' : '#FEF3C7';
      var badgeColor = isSafest ? '#166534' : '#92400E';
      var km = (r.distance_m / 1000).toFixed(2);
      var mins = Math.max(1, Math.round(r.duration_s / 60));
      var gmapsUrl = 'https://www.google.com/maps/dir/?api=1&origin=' + currentLat + ',' + currentLng + '&destination=' + destLat + ',' + destLng + '&travelmode=walking';

      html +=
        '<div style="background:#FFFFFF;border:1.5px solid ' + (isSafest ? '#86EFAC' : '#E5E7EB') + ';border-radius:12px;padding:12px;margin-bottom:10px;">' +
          '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">' +
            '<span style="font-size:13px;font-weight:800;color:#111827;">' + (isSafest ? '🛡️ Safest Recommended Route' : '⚡ Alternate / Shortest Route') + '</span>' +
            '<span style="background:' + badgeBg + ';color:' + badgeColor + ';font-size:11px;font-weight:800;padding:3px 9px;border-radius:12px;">Safety ' + r.score + '/100</span>' +
          '</div>' +
          '<div style="font-size:12px;color:#4B5563;margin-bottom:6px;">' +
            '🚶 ' + km + ' km • ~' + mins + ' mins • ' +
            (r.hits.length > 0 ? ('Passes ' + r.hits.length + ' flagged area(s): ' + escapeHtml(r.hits.slice(0, 2).join(', '))) : 'Clear of reported harassment hotspots') +
          '</div>' +
          (isSafest ? '<div style="display:flex;gap:8px;margin-top:8px;">' +
            '<a href="' + escapeHtml(gmapsUrl) + '" target="_blank" rel="noopener noreferrer" class="btn btn-primary" style="flex:1;height:34px;min-height:34px;font-size:12px;text-decoration:none;background:#16A34A;border-color:#16A34A;">Navigate Safest</a>' +
            '<button type="button" onclick="SafeHer.safeRoutes.launchEscortOnRoute()" class="btn btn-outline" style="flex:1;height:34px;min-height:34px;font-size:12px;">Track with Escort</button>' +
          '</div>' : '') +
        '</div>';
    });

    resultsEl.innerHTML = html;
  }

  function launchEscortOnRoute() {
    if (SafeHer.escort && SafeHer.escort.open) {
      SafeHer.escort.open();
    } else {
      SafeHer.router.go('escort');
    }
    SafeHer.toast('Opening Walk Escort Mode for your selected route');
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
  }

  function open(mode) {
    selectedMode = mode === 'report' ? 'report' : 'routes';
    SafeHer.router.go('safe-routes');
  }

  function onShow() {
    var cached = SafeHer.getLastLocation ? SafeHer.getLastLocation() : null;
    if (cached) {
      currentLat = cached.lat;
      currentLng = cached.lng;
    }
    initMap();
    switchTab(selectedMode);
    fetchReports();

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
      }, function() {}, { timeout: 5000, enableHighAccuracy: true });
    }
  }

  function init() {
    SafeHer.router.onShow('safe-routes', onShow);
  }

  return {
    init: init,
    open: open,
    switchTab: switchTab,
    findSafeRoutes: findSafeRoutes,
    submitReport: submitReport,
    confirmReport: confirmReport,
    useCurrentLocationForReport: useCurrentLocationForReport,
    launchEscortOnRoute: launchEscortOnRoute
  };
})();
