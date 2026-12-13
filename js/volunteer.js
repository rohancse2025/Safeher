// js/volunteer.js – Connected Volunteer Availability, Web Push + Inbox Polling, and Transactional SOS Response
SafeHer.volunteer = (function() {
  'use strict';

  var dismissedAlertId = null;
  var currentAlertId = null;
  var currentRequestId = null;
  var currentVerificationCode = null;
  var pollingTimer = null;
  var countdownTimer = null;
  var currentExpiresAtMs = null;
  var lastNotifiedReqKey = null;
  var lastBannerBeep = 0;

  var simulatedAlertData = null;
  var lastPolledAlertData = null;

  function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatDistanceBand(distKm, distanceBand) {
    if (distanceBand) return distanceBand;
    if (distKm === undefined || distKm === null) return 'Nearby';
    if (distKm < 0.5) return 'under 500m';
    if (distKm < 1.3) return 'about 1 km';
    if (distKm < 1.7) return 'about 1.5 km';
    return 'about ' + Number(distKm).toFixed(1) + ' km';
  }

  function updatePushStatusIndicator(prof) {
    var row = document.getElementById('volunteer-push-status-row');
    var txt = document.getElementById('volunteer-push-status-text');
    var btn = document.getElementById('volunteer-enable-push-btn');
    if (!row || !txt) return;

    var vapidOk = prof ? !!prof.vapidConfigured : false;
    var pushSub = prof ? !!prof.pushSubscribed : false;
    var browserPerm = (typeof Notification !== 'undefined') ? Notification.permission : 'unsupported';

    if (!vapidOk) {
      txt.textContent = 'Notification channel: Live App Inbox (Server Web Push unconfigured)';
      if (btn) btn.style.display = 'none';
    } else if (pushSub && browserPerm === 'granted') {
      txt.textContent = 'Notification channel: Web Push + Live Inbox Active';
      txt.style.color = '#166534';
      if (btn) btn.style.display = 'none';
    } else if (browserPerm === 'denied') {
      txt.textContent = 'Browser notifications blocked — using Live App Inbox polling only';
      txt.style.color = '#991B1B';
      if (btn) btn.style.display = 'none';
    } else {
      txt.textContent = 'Live App Inbox Active (Web Push not subscribed yet)';
      txt.style.color = '#92400E';
      if (btn) btn.style.display = (prof && prof.status === 'approved') ? 'inline-block' : 'none';
    }
  }

  function enablePushForVolunteer() {
    if (SafeHer.profile && SafeHer.profile.togglePushNotifications) {
      SafeHer.profile.togglePushNotifications(true);
      setTimeout(function() {
        if (SafeHer.api && SafeHer.api.getVolunteerServerProfile) {
          SafeHer.api.getVolunteerServerProfile(function(err, p) {
            if (!err && p) updatePushStatusIndicator(p);
          });
        }
      }, 1500);
      return;
    }
    if (SafeHer.toast) SafeHer.toast('Open Profile -> Push Notifications to subscribe.');
  }

  // ─── 10-Second Connected Inbox Polling ─────────────────────
  function startPolling() {
    stopPolling();
    if (!SafeHer.api || !SafeHer.api.getToken || !SafeHer.api.getToken()) {
      return;
    }
    pollNearbyAlerts();
    pollingTimer = setInterval(pollNearbyAlerts, 10000);
  }

  function stopPolling() {
    if (pollingTimer) {
      clearInterval(pollingTimer);
      pollingTimer = null;
    }
  }

  function startExpiryCountdown(remSecs) {
    if (countdownTimer) {
      clearInterval(countdownTimer);
      countdownTimer = null;
    }
    if (!remSecs || remSecs <= 0) {
      currentExpiresAtMs = null;
      return;
    }
    currentExpiresAtMs = Date.now() + (remSecs * 1000);
    renderExpiryTick();
    countdownTimer = setInterval(renderExpiryTick, 1000);
  }

  function renderExpiryTick() {
    var el = document.getElementById('volunteer-alert-expiry');
    if (!el || !currentExpiresAtMs) return;
    var left = Math.max(0, Math.floor((currentExpiresAtMs - Date.now()) / 1000));
    if (left <= 0) {
      el.textContent = 'Request window expired — refreshing inbox...';
      if (countdownTimer) {
        clearInterval(countdownTimer);
        countdownTimer = null;
      }
      pollNearbyAlerts();
      return;
    }
    var m = Math.floor(left / 60);
    var s = left % 60;
    el.textContent = 'Request expires in ' + m + 'm ' + (s < 10 ? '0' : '') + s + 's';
  }

  function pollNearbyAlerts() {
    if (!SafeHer.api || !SafeHer.api.getToken || !SafeHer.api.getToken()) {
      stopPolling();
      hideAlertCard();
      hideGlobalBanner();
      hideEmergencyModal();
      return;
    }
    var profile = SafeHer.api ? SafeHer.api.getVolunteerProfile() : null;
    if (!profile || profile.status !== 'approved' || !profile.isAvailable) {
      if (!simulatedAlertData) {
        hideAlertCard();
        hideGlobalBanner();
        hideEmergencyModal();
      }
      return;
    }

    var fetcher = (SafeHer.api && SafeHer.api.getVolunteerRequestsInbox)
      ? SafeHer.api.getVolunteerRequestsInbox
      : (SafeHer.api && SafeHer.api.getNearbyAlerts);
    if (!fetcher) return;

    fetcher.call(SafeHer.api, function(err, rawAlerts, meta) {
      if (meta) {
        profile.status = meta.approval_status || profile.status;
        profile.isAvailable = !!meta.available;
        profile.pushSubscribed = !!meta.push_subscribed;
        profile.vapidConfigured = !!meta.vapid_configured;
        if (SafeHer.storage && SafeHer.storage.set) SafeHer.storage.set('volunteer_profile', profile);
        updatePushStatusIndicator(profile);
        if (meta.approval_status !== 'approved' || !meta.available) {
          stopPolling();
          renderProfileCard(profile);
        }
      }

      var alerts = (rawAlerts || []).filter(function(a) {
        return a && a.mode !== 'share_location' && a.mode !== 'ride_safety';
      });

      if (!err && alerts.length > 0) {
        var firstAlert = alerts[0];
        var id = firstAlert.alert_id || firstAlert.id;
        currentAlertId = id;
        currentRequestId = firstAlert.request_id || null;
        lastPolledAlertData = firstAlert;

        if (dismissedAlertId && dismissedAlertId === id && !firstAlert.responded) {
          hideAlertCard();
          hideGlobalBanner();
          hideEmergencyModal();
          return;
        }

        showAlertCardData(firstAlert);

        var reqKey = String(id) + ':' + String(firstAlert.request_id || '');
        if (!firstAlert.responded && lastNotifiedReqKey !== reqKey) {
          lastNotifiedReqKey = reqKey;
          fireBrowserNotification(firstAlert);
          showGlobalBanner(firstAlert);
          showEmergencyModal(firstAlert);
        } else if (firstAlert.responded) {
          hideGlobalBanner();
          hideEmergencyModal();
        }
      } else if (simulatedAlertData && dismissedAlertId !== simulatedAlertData.id) {
        showAlertCardData(simulatedAlertData);
      } else {
        currentAlertId = null;
        currentRequestId = null;
        hideAlertCard();
        hideGlobalBanner();
        hideEmergencyModal();
      }
    });
  }

  function fireBrowserNotification(alertData) {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    try {
      var dist = formatDistanceBand(alertData.distance_km, alertData.distance_band);
      var n = new Notification('SafeHer Emergency Request #' + (alertData.request_id || alertData.id), {
        body: 'Someone nearby (' + dist + ') triggered SOS. Open Volunteers to accept or decline.',
        icon: './assets/logo.png',
        tag: 'safeher-req-' + (alertData.alert_id || alertData.id)
      });
      n.onclick = function() {
        try { window.focus(); } catch (e) {}
        SafeHer.router.go('volunteers');
      };
    } catch (e) {}
  }

  function playAlertBeep() {
    var now = Date.now();
    if (now - lastBannerBeep < 3500) return;
    lastBannerBeep = now;
    try {
      var ctx = new (window.AudioContext || window.webkitAudioContext)();
      var osc = ctx.createOscillator();
      var gain = ctx.createGain();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(880, ctx.currentTime);
      osc.frequency.setValueAtTime(660, ctx.currentTime + 0.15);
      osc.frequency.setValueAtTime(880, ctx.currentTime + 0.3);
      gain.gain.setValueAtTime(0.3, ctx.currentTime);
      gain.gain.linearRampToValueAtTime(0.01, ctx.currentTime + 0.45);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.45);
    } catch (e) {}
  }

  function showEmergencyModal(alertData) {
    var modal = document.getElementById('global-volunteer-sos-modal');
    if (!modal) {
      modal = document.createElement('div');
      modal.id = 'global-volunteer-sos-modal';
      modal.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.85);z-index:99999999;display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box;';
      document.body.appendChild(modal);
    }
    var dist = formatDistanceBand(alertData.distance_km, alertData.distance_band);
    var alertId = alertData.alert_id || alertData.id;
    var reqId = alertData.request_id || alertId;
    var safetyMsg = alertData.safety_instruction || 'Call 112 first. Do not confront anyone.';
    currentAlertId = alertId;
    currentRequestId = alertData.request_id || null;

    modal.innerHTML = '<div style="background:#FFFFFF;border-radius:18px;max-width:390px;width:100%;padding:22px 20px;text-align:center;box-shadow:0 20px 48px rgba(0,0,0,0.5);border:2.5px solid #DC2626;box-sizing:border-box;">' +
      '<div style="width:60px;height:60px;border-radius:50%;background:#FEE2E2;margin:0 auto 10px;display:flex;align-items:center;justify-content:center;">' +
        '<span class="material-symbols-rounded" style="color:#DC2626;font-size:34px;">emergency</span>' +
      '</div>' +
      '<span style="display:inline-block;background:#FEE2E2;color:#991B1B;font-weight:800;font-size:11px;padding:3px 10px;border-radius:12px;margin-bottom:6px;">REQUEST #' + escapeHtml(String(reqId)) + ' • SOS</span>' +
      '<h3 style="margin:4px 0 6px;font-size:18px;color:#111827;font-weight:800;">Emergency Assistance Request</h3>' +
      '<p style="margin:0 0 12px;font-size:12px;color:#4B5563;line-height:1.4;">Verified responder help requested nearby. Victim details remain hidden until you accept.</p>' +
      '<div style="background:#FEF2F2;border:1.5px solid #FCA5A5;border-radius:10px;padding:11px;margin-bottom:16px;text-align:left;font-size:12px;color:#7F1D1D;">' +
        '<div style="margin-bottom:4px;"><strong>Distance:</strong> ' + escapeHtml(dist) + '</div>' +
        '<div style="margin-bottom:4px;"><strong>Time:</strong> ' + escapeHtml(alertData.requested_at || alertData.time || 'Just now') + '</div>' +
        '<div><strong>Safety:</strong> ' + escapeHtml(safetyMsg) + '</div>' +
      '</div>' +
      '<div style="display:flex;flex-direction:column;gap:8px;">' +
        '<button type="button" onclick="SafeHer.volunteer.respondComingFromModal()" style="width:100%;padding:13px;background:#16A34A;color:#FFFFFF;border:none;border-radius:10px;font-weight:800;font-size:14px;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:8px;">' +
          '<span class="material-symbols-rounded" style="font-size:20px;">directions_run</span>Accept Request (I’m Coming)' +
        '</button>' +
        '<button type="button" onclick="SafeHer.volunteer.declineFromModal()" style="width:100%;padding:10px;background:transparent;color:#6B7280;border:1px solid #D1D5DB;border-radius:8px;font-size:12px;cursor:pointer;font-weight:600;">' +
          'Decline Request' +
        '</button>' +
      '</div>' +
    '</div>';
    modal.style.display = 'flex';
    playAlertBeep();
    if (navigator.vibrate) {
      try { navigator.vibrate([300, 150, 300]); } catch (e) {}
    }
  }

  function hideEmergencyModal() {
    var modal = document.getElementById('global-volunteer-sos-modal');
    if (modal) modal.style.display = 'none';
  }

  function declineFromModal() {
    hideEmergencyModal();
    respondCantHelp();
  }

  function respondComingFromModal() {
    hideEmergencyModal();
    confirmSafeComing();
    SafeHer.router.go('volunteers');
  }

  function showGlobalBanner(alertData) {
    var banner = document.getElementById('global-volunteer-sos-banner');
    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'global-volunteer-sos-banner';
      banner.style.cssText = 'position:fixed;top:10px;left:12px;right:12px;background:#B91C1C;color:#FFFFFF;padding:12px 14px;border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,0.35);z-index:999999;display:flex;align-items:center;justify-content:space-between;gap:10px;';
      document.body.appendChild(banner);
    }
    var dist = formatDistanceBand(alertData.distance_km, alertData.distance_band);
    banner.innerHTML = '<div style="display:flex;align-items:center;gap:10px;flex:1;">' +
      '<span class="material-symbols-rounded" style="font-size:24px;color:#FEE2E2;">emergency</span>' +
      '<div>' +
        '<strong style="display:block;font-size:12px;">SOS REQUEST (' + escapeHtml(dist) + ')</strong>' +
        '<span style="font-size:11px;color:#FECACA;">Tap to view &amp; respond</span>' +
      '</div>' +
    '</div>' +
    '<button type="button" onclick="SafeHer.volunteer.openAlertFromBanner()" style="background:#FFFFFF;color:#B91C1C;font-weight:700;font-size:12px;padding:7px 14px;border:none;border-radius:6px;cursor:pointer;white-space:nowrap;">Open</button>';
    banner.style.display = 'flex';
  }

  function hideGlobalBanner() {
    var banner = document.getElementById('global-volunteer-sos-banner');
    if (banner) banner.style.display = 'none';
  }

  function openAlertFromBanner() {
    hideGlobalBanner();
    SafeHer.router.go('volunteers');
  }

  // ─── Availability & GPS Permission Workflow ────────────────
  function refreshVolunteerLocation() {
    var profile = SafeHer.api ? SafeHer.api.getVolunteerProfile() : {};
    if (!navigator.geolocation) {
      SafeHer.toast('Geolocation is unsupported in this browser.');
      return;
    }
    SafeHer.toast('Updating volunteer GPS location...');
    navigator.geolocation.getCurrentPosition(
      function(pos) {
        profile.lat = pos.coords.latitude;
        profile.lng = pos.coords.longitude;
        profile.locationFresh = true;
        if (SafeHer.setLastLocation) SafeHer.setLastLocation(profile.lat, profile.lng);
        if (SafeHer.api && SafeHer.api.setVolunteerProfile) {
          SafeHer.api.setVolunteerProfile(profile, function(err, saved) {
            if (!err && saved) {
              var posText = document.getElementById('volunteer-pos-text');
              if (posText && saved.lat && saved.lng) {
                posText.textContent = 'GPS active: ' + Number(saved.lat).toFixed(4) + ', ' + Number(saved.lng).toFixed(4);
              }
              SafeHer.toast('Volunteer GPS updated.');
              updateHomeVolunteerCount();
            }
          });
        }
      },
      function() {
        SafeHer.toast('GPS permission denied. Location is required to match nearby requests.');
      },
      { timeout: 6000, enableHighAccuracy: true }
    );
  }

  function toggleAvailable(isAvailable) {
    var profile = SafeHer.api ? SafeHer.api.getVolunteerProfile() : {};
    var toggle = document.getElementById('volunteer-available-toggle');
    var status = profile.status || 'not_registered';

    if (status === 'suspended' || status === 'rejected' || status === 'expired') {
      if (toggle) toggle.checked = false;
      SafeHer.toast('Availability disabled (account status: ' + status + ').');
      return;
    }

    // Strict Registered != Verified separation: do NOT fake self-approval!
    if (isAvailable && status !== 'approved') {
      if (toggle) toggle.checked = false;
      SafeHer.toast('Admin verification is required before going available for SOS requests.');
      var banner = document.getElementById('volunteer-admin-approval-banner');
      if (banner) {
        banner.style.display = 'block';
        banner.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      return;
    }

    var descEl = document.getElementById('volunteer-status-desc');
    var posRow = document.getElementById('volunteer-pos-row');
    var posText = document.getElementById('volunteer-pos-text');

    if (isAvailable) {
      function commitAvailability(lat, lng) {
        profile.isAvailable = true;
        profile.lat = lat;
        profile.lng = lng;
        profile.updatedAt = Date.now();
        if (SafeHer.setLastLocation) SafeHer.setLastLocation(lat, lng);

        if (SafeHer.api && SafeHer.api.setVolunteerProfile) {
          SafeHer.api.setVolunteerProfile(profile, function(err, saved) {
            if (err) {
              if (toggle) toggle.checked = false;
              SafeHer.toast('Could not update availability: ' + err);
              return;
            }
            if (saved) {
              profile.status = saved.status;
              profile.isAvailable = !!saved.available;
              renderProfileCard(profile);
              if (saved.status !== 'approved') {
                if (toggle) toggle.checked = false;
                SafeHer.toast(saved.message || 'Verification required before going available.');
                return;
              }
            }
            if (descEl) descEl.textContent = 'You are available for verified nearby SOS requests.';
            if (posRow) posRow.style.display = 'flex';
            if (posText) posText.textContent = 'GPS active: ' + lat.toFixed(4) + ', ' + lng.toFixed(4);
            updateHomeVolunteerCount();
            updatePushStatusIndicator(profile);
            startPolling();
            SafeHer.toast('Available to help enabled');
          });
        }
      }

      if (navigator.geolocation) {
        SafeHer.toast('Requesting GPS location to match nearby requests...');
        navigator.geolocation.getCurrentPosition(
          function(pos) {
            commitAvailability(pos.coords.latitude, pos.coords.longitude);
          },
          function() {
            var lastLoc = (SafeHer.getLastLocation) ? SafeHer.getLastLocation() : null;
            if (lastLoc && lastLoc.lat && lastLoc.lng) {
              commitAvailability(lastLoc.lat, lastLoc.lng);
            } else {
              if (toggle) toggle.checked = false;
              SafeHer.toast('Location permission is required to receive nearby SOS requests.');
            }
          },
          { timeout: 6000, enableHighAccuracy: true }
        );
      } else {
        if (toggle) toggle.checked = false;
        SafeHer.toast('Geolocation unsupported on this device.');
      }
    } else {
      profile.isAvailable = false;
      profile.updatedAt = Date.now();
      if (SafeHer.api && SafeHer.api.setVolunteerProfile) {
        SafeHer.api.setVolunteerProfile(profile, function() {
          updateHomeVolunteerCount();
        });
      }
      if (descEl) descEl.textContent = 'Turn on to receive verified SOS requests near you.';
      if (posRow) posRow.style.display = 'none';
      stopPolling();
      hideAlertCard();
      updateHomeVolunteerCount();
      SafeHer.toast('Availability turned off');
    }
  }

  function hideAlertCard() {
    var card = document.getElementById('volunteer-alert-card');
    if (card) card.style.display = 'none';
    if (countdownTimer) {
      clearInterval(countdownTimer);
      countdownTimer = null;
    }
  }

  function showAlertCardData(alertData) {
    var card = document.getElementById('volunteer-alert-card');
    var badgeEl = document.getElementById('volunteer-alert-req-badge');
    var statusPillEl = document.getElementById('volunteer-alert-status-pill');
    var titleEl = document.getElementById('volunteer-alert-title-text');
    var timeEl = document.getElementById('volunteer-alert-time');
    var distEl = document.getElementById('volunteer-alert-dist-text');
    var approxAreaEl = document.getElementById('volunteer-alert-approx-area');
    var expiryEl = document.getElementById('volunteer-alert-expiry');
    var silentWarningEl = document.getElementById('volunteer-alert-silent-warning');
    var actionsGroup = document.getElementById('volunteer-alert-actions');
    var confirmedContainer = document.getElementById('volunteer-confirmed-coming-container');
    var mapLink = document.getElementById('volunteer-alert-map-link');
    var codeDisplay = document.getElementById('volunteer-verification-code-display');

    var alertId = alertData.alert_id || alertData.id;
    currentAlertId = alertId;
    currentRequestId = alertData.request_id || null;

    var isDemo = !!alertData.isDemo;
    if (badgeEl) {
      badgeEl.textContent = isDemo ? 'DEMO PRACTICE SOS' : ('REQUEST #' + (alertData.request_id || alertId));
    }
    if (statusPillEl) {
      var stLabel = alertData.responded ? 'Accepted' : (alertData.request_status === 'viewed' ? 'Viewed' : 'Pending');
      statusPillEl.textContent = stLabel;
      statusPillEl.style.background = alertData.responded ? '#DCFCE7' : '#FEF3C7';
      statusPillEl.style.color = alertData.responded ? '#166534' : '#92400E';
    }
    if (titleEl) {
      titleEl.textContent = isDemo
        ? 'Local Demo Practice Request (Not a real SOS)'
        : 'Emergency SOS assistance requested nearby';
    }
    if (timeEl) timeEl.textContent = alertData.time || alertData.requested_at || 'Active now';
    if (distEl) distEl.textContent = formatDistanceBand(alertData.distance_km, alertData.distance_band);

    if (approxAreaEl) {
      if (alertData.responded && alertData.lat && alertData.lng) {
        approxAreaEl.textContent = 'Accepted — exact GPS directions unlocked below.';
      } else if (alertData.approximate_lat && alertData.approximate_lng) {
        approxAreaEl.textContent = 'Approx. cell: ~' + alertData.approximate_lat + ', ' + alertData.approximate_lng + ' (exact GPS hidden until accepted)';
      } else {
        approxAreaEl.textContent = 'Exact location hidden until you accept this request';
      }
    }

    if (silentWarningEl) {
      silentWarningEl.style.display = (alertData.mode === 'silent') ? 'block' : 'none';
    }

    if (alertData.responded) {
      if (actionsGroup) actionsGroup.style.display = 'none';
      if (confirmedContainer) confirmedContainer.style.display = 'block';
      if (expiryEl) expiryEl.textContent = 'Accepted — follow safety guidance & share code on arrival';
      if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }

      var destLat = alertData.lat;
      var destLng = alertData.lng;
      var mapsHref = alertData.maps_link || (destLat && destLng ? ('https://www.google.com/maps?q=' + destLat + ',' + destLng) : '#');
      if (mapLink) {
        mapLink.href = mapsHref;
        mapLink.style.display = (destLat && destLng) ? 'flex' : 'none';
      }
      var code = alertData.verification_code || currentVerificationCode || '----';
      if (codeDisplay) codeDisplay.textContent = code;
    } else {
      if (actionsGroup) actionsGroup.style.display = 'flex';
      if (confirmedContainer) confirmedContainer.style.display = 'none';
      if (alertData.remaining_seconds && !isDemo) {
        startExpiryCountdown(alertData.remaining_seconds);
      } else if (expiryEl) {
        expiryEl.textContent = isDemo ? 'Local practice preview only' : 'Active request awaiting response';
      }
    }

    if (card) card.style.display = 'block';
  }

  // ─── Safe Confirmation Modal & Transactional Accept/Decline ──
  function promptSafeConfirm() {
    var modal = document.getElementById('volunteer-safe-modal');
    if (modal) modal.style.display = 'flex';
    else confirmSafeComing();
  }

  function cancelSafeConfirm() {
    var modal = document.getElementById('volunteer-safe-modal');
    if (modal) modal.style.display = 'none';
  }

  function simulateNearbyAlert() {
    var loc = SafeHer.getLastLocation ? SafeHer.getLastLocation() : null;
    var baseLat = (loc && loc.lat) ? loc.lat : 12.9716;
    var baseLng = (loc && loc.lng) ? loc.lng : 77.5946;
    var simLat = parseFloat((baseLat + 0.0028).toFixed(6));
    var simLng = parseFloat((baseLng + 0.0021).toFixed(6));

    dismissedAlertId = null;
    currentAlertId = 'demo_' + Date.now();
    currentRequestId = null;
    currentVerificationCode = String(Math.floor(1000 + Math.random() * 9000));
    simulatedAlertData = {
      id: currentAlertId,
      alert_id: currentAlertId,
      isDemo: true,
      mode: 'normal',
      time: 'Practice Demo',
      distance_km: 0.38,
      distance_band: 'under 500m',
      approximate_lat: simLat.toFixed(3),
      approximate_lng: simLng.toFixed(3),
      lat: simLat,
      lng: simLng,
      responded: false,
      verification_code: currentVerificationCode
    };
    showAlertCardData(simulatedAlertData);
    SafeHer.toast('Local UI practice request opened (no real alert created).');
  }

  function confirmSafeComing() {
    cancelSafeConfirm();
    var alertId = currentAlertId;
    var reqId = currentRequestId;
    if (!alertId) {
      SafeHer.toast('No active request selected');
      return;
    }

    if (String(alertId).indexOf('demo_') === 0 && simulatedAlertData) {
      simulatedAlertData.responded = true;
      currentVerificationCode = simulatedAlertData.verification_code || '4829';
      showAlertCardData(simulatedAlertData);
      SafeHer.toast('Practice accepted (Demo only): Code ' + currentVerificationCode);
      return;
    }

    var onDone = function(err, data) {
      if (err || !data) {
        SafeHer.toast(err || 'Unable to accept request right now.');
        pollNearbyAlerts();
        return;
      }
      currentVerificationCode = data.verification_code || currentVerificationCode;
      if (lastPolledAlertData) {
        lastPolledAlertData.responded = true;
        lastPolledAlertData.request_status = 'accepted';
        lastPolledAlertData.verification_code = currentVerificationCode;
        if (data.exact_location && data.exact_location.lat) {
          lastPolledAlertData.lat = data.exact_location.lat;
          lastPolledAlertData.lng = data.exact_location.lng;
          lastPolledAlertData.maps_link = data.exact_location.maps_link;
        }
        showAlertCardData(lastPolledAlertData);
      }
      SafeHer.toast('Request accepted! Verification code: ' + (currentVerificationCode || '----'));
    };

    if (reqId && SafeHer.api && SafeHer.api.respondToVolunteerRequest) {
      SafeHer.api.respondToVolunteerRequest(reqId, 'accept', onDone);
    } else if (SafeHer.api && SafeHer.api.respondToAlert) {
      SafeHer.api.respondToAlert(alertId, 'coming', onDone);
    }
  }

  function completeActiveRequest() {
    if (simulatedAlertData && String(currentAlertId).indexOf('demo_') === 0) {
      simulatedAlertData = null;
      currentAlertId = null;
      hideAlertCard();
      SafeHer.toast('Practice flow completed.');
      return;
    }
    if (!currentRequestId || !SafeHer.api || !SafeHer.api.completeVolunteerRequest) {
      SafeHer.toast('No active accepted request ID found.');
      return;
    }
    SafeHer.api.completeVolunteerRequest(currentRequestId, function(err) {
      if (err) {
        SafeHer.toast(err);
        return;
      }
      currentAlertId = null;
      currentRequestId = null;
      currentVerificationCode = null;
      hideAlertCard();
      SafeHer.toast('Assistance marked completed. Thank you!');
      render(true);
    });
  }

  function respondCantContinue() {
    var alertId = currentAlertId;
    var reqId = currentRequestId;
    if (!alertId) return;

    if (String(alertId).indexOf('demo_') === 0) {
      simulatedAlertData = null;
      hideAlertCard();
      SafeHer.toast('Practice request cancelled.');
      return;
    }

    var onDone = function(err) {
      if (err) {
        SafeHer.toast(err);
        return;
      }
      dismissedAlertId = alertId;
      currentAlertId = null;
      currentRequestId = null;
      currentVerificationCode = null;
      hideAlertCard();
      SafeHer.toast('Released request — alert re-opened for other nearby verified volunteers.');
    };

    if (reqId && SafeHer.api && SafeHer.api.respondToVolunteerRequest) {
      SafeHer.api.respondToVolunteerRequest(reqId, 'cancel', onDone);
    } else if (SafeHer.api && SafeHer.api.respondToAlert) {
      SafeHer.api.respondToAlert(alertId, 'cannot', onDone);
    }
  }

  function respondCantHelp() {
    var alertId = currentAlertId;
    var reqId = currentRequestId;
    if (!alertId) return;

    if (String(alertId).indexOf('demo_') === 0) {
      simulatedAlertData = null;
      hideAlertCard();
      SafeHer.toast('Practice alert dismissed.');
      return;
    }

    var onDone = function(err) {
      if (err) {
        SafeHer.toast(err);
        return;
      }
      dismissedAlertId = alertId;
      currentAlertId = null;
      currentRequestId = null;
      hideAlertCard();
      SafeHer.toast('Request declined.');
    };

    if (reqId && SafeHer.api && SafeHer.api.respondToVolunteerRequest) {
      SafeHer.api.respondToVolunteerRequest(reqId, 'decline', onDone);
    } else if (SafeHer.api && SafeHer.api.respondToAlert) {
      SafeHer.api.respondToAlert(alertId, 'cannot', onDone);
    }
  }

  function updateHomeVolunteerCount() {
    var countEl = document.getElementById('home-volunteers-count');
    var subEl = document.getElementById('home-volunteers-sub');
    if (!countEl) return;

    var loc = (SafeHer.api && SafeHer.api.getLiveLocation) ? SafeHer.api.getLiveLocation() : null;
    if (!loc && SafeHer.getLastLocation) loc = SafeHer.getLastLocation();

    if (SafeHer.api && SafeHer.api.getAvailableVolunteersCount) {
      SafeHer.api.getAvailableVolunteersCount(function(err, count) {
        if (!err && count !== undefined && count !== null && countEl) {
          var finalCount = Number(count) || 0;
          countEl.textContent = String(finalCount);
          if (subEl) {
            subEl.textContent = finalCount > 0 ? (finalCount + ' verified & ready') : 'No nearby volunteers';
          }
        }
      }, loc);
    }
  }

  function renderProfileCard(profile) {
    var status = profile.status || 'not_registered';
    var level = profile.level || 'provisional';
    var badge = profile.badge || (level === 'trusted' ? 'Trusted' : 'Provisional');
    var completed = profile.completed_responses || 0;
    var validUntil = profile.valid_until;

    var suspendedBox = document.getElementById('volunteer-suspended-box');
    var toggle = document.getElementById('volunteer-available-toggle');
    var descEl = document.getElementById('volunteer-status-desc');

    if (status === 'suspended') {
      if (suspendedBox) suspendedBox.style.display = 'block';
      if (toggle) { toggle.checked = false; toggle.disabled = true; }
      if (descEl) descEl.textContent = 'Your account is paused while we review a report.';
    } else {
      if (suspendedBox) suspendedBox.style.display = 'none';
      if (toggle) {
        toggle.disabled = (status !== 'approved');
        if (status !== 'approved') toggle.checked = false;
      }
      if (descEl && status !== 'approved') {
        descEl.textContent = 'Complete verification & admin approval before going available.';
      }
    }

    var levelBadge = document.getElementById('volunteer-level-badge');
    var levelText = document.getElementById('volunteer-level-text');
    var statusPill = document.getElementById('volunteer-status-pill');
    var completedEl = document.getElementById('volunteer-completed-responses');
    var explanationEl = document.getElementById('volunteer-level-explanation');
    var expiryTextEl = document.getElementById('volunteer-expiry-text');
    var reverifyBtn = document.getElementById('volunteer-reverify-btn');

    if (levelText) levelText.textContent = badge;
    if (levelBadge) {
      levelBadge.style.background = badge === 'Trusted' ? '#E8F5E9' : '#FCEFF3';
      levelBadge.style.color = badge === 'Trusted' ? '#2E7D32' : 'var(--crimson)';
      levelBadge.style.borderColor = badge === 'Trusted' ? '#A5D6A7' : 'var(--crimson)';
    }

    if (statusPill) {
      var displayStatus = status.charAt(0).toUpperCase() + status.slice(1).replace(/_/g, ' ');
      statusPill.textContent = 'Status: ' + displayStatus;
      if (status === 'approved') {
        statusPill.style.background = '#E8F5E9';
        statusPill.style.color = '#2E7D32';
      } else if (status === 'suspended' || status === 'rejected' || status === 'expired') {
        statusPill.style.background = '#FFEBEE';
        statusPill.style.color = '#C62828';
      } else {
        statusPill.style.background = '#F0F0F0';
        statusPill.style.color = '#555';
      }
    }

    if (completedEl) completedEl.textContent = completed + ' response' + (completed === 1 ? '' : 's');
    if (explanationEl) {
      explanationEl.textContent = 'Provisional volunteers see an approximate location first. Trusted status requires 3 completed responses and 30+ days approved.';
    }

    if (expiryTextEl) {
      if (validUntil) {
        var dateOnly = String(validUntil).split(' ')[0];
        expiryTextEl.textContent = 'Verification valid until: ' + dateOnly;
        try {
          var expDate = new Date(validUntil.replace(' ', 'T'));
          var diffDays = (expDate - new Date()) / (1000 * 60 * 60 * 24);
          if (reverifyBtn) {
            if (diffDays <= 30) {
              reverifyBtn.style.display = 'inline-block';
              reverifyBtn.textContent = diffDays <= 0 ? 'Expired - Re-verify' : 'Re-verify';
            } else {
              reverifyBtn.style.display = 'none';
            }
          }
        } catch (e) {
          if (reverifyBtn) reverifyBtn.style.display = 'none';
        }
      } else {
        expiryTextEl.textContent = status === 'approved' ? 'Verification active' : 'Verification pending';
        if (reverifyBtn) reverifyBtn.style.display = 'none';
      }
    }

    var approvalBanner = document.getElementById('volunteer-admin-approval-banner');
    if (approvalBanner) {
      approvalBanner.style.display = (status !== 'approved' && status !== 'suspended') ? 'block' : 'none';
    }
    updatePushStatusIndicator(profile);
  }

  function reverify() {
    if (SafeHer.volunteerApply && SafeHer.volunteerApply.initOrRender) {
      SafeHer.volunteerApply.initOrRender();
    }
    SafeHer.toast('Please review and re-submit your verification details');
  }

  function saveNote() {
    var noteInput = document.getElementById('volunteer-note-input');
    var note = noteInput ? noteInput.value.trim() : '';
    if (!note) {
      SafeHer.toast('Please enter a note for verification');
      return;
    }
    var profile = SafeHer.api ? SafeHer.api.getVolunteerProfile() : {};
    profile.note = note;
    if (SafeHer.api && SafeHer.api.setVolunteerProfile) {
      SafeHer.api.setVolunteerProfile(profile, function(err, saved) {
        if (!err) {
          SafeHer.toast('Note saved.');
          renderProfileCard(saved || profile);
        } else {
          SafeHer.toast('Failed to save note');
        }
      });
    }
  }

  function render(skipWizard) {
    var profile = SafeHer.api ? SafeHer.api.getVolunteerProfile() : { isAvailable: false };
    document.querySelectorAll('.volunteer-status-card').forEach(function(card) { card.style.display = 'block'; });
    renderProfileCard(profile);

    if (!skipWizard && SafeHer.volunteerApply && SafeHer.volunteerApply.initOrRender) {
      SafeHer.volunteerApply.initOrRender();
    }

    if (SafeHer.api && SafeHer.api.getVolunteerServerProfile) {
      SafeHer.api.getVolunteerServerProfile(function(err, serverProf) {
        if (!err && serverProf) {
          renderProfileCard(serverProf);
          var toggle = document.getElementById('volunteer-available-toggle');
          var descEl = document.getElementById('volunteer-status-desc');
          var posRow = document.getElementById('volunteer-pos-row');
          var posText = document.getElementById('volunteer-pos-text');

          if (toggle) {
            toggle.disabled = (serverProf.status !== 'approved');
            toggle.checked = (serverProf.status === 'approved' && !!serverProf.isAvailable);
          }

          if (serverProf.status === 'approved' && serverProf.isAvailable) {
            if (descEl) descEl.textContent = 'You are available for verified nearby SOS requests.';
            if (posRow) posRow.style.display = 'flex';
            if (posText) {
              posText.textContent = (serverProf.lat && serverProf.lng)
                ? ('GPS ' + (serverProf.locationFresh ? 'active: ' : '(stale - tap Refresh): ') + Number(serverProf.lat).toFixed(4) + ', ' + Number(serverProf.lng).toFixed(4))
                : 'GPS missing — tap Refresh GPS';
            }
            startPolling();
          } else {
            if (posRow) posRow.style.display = 'none';
            stopPolling();
            if (!simulatedAlertData) hideAlertCard();
          }
        }
      });
    }
  }

  function init() {
    var prof = SafeHer.api ? SafeHer.api.getVolunteerProfile() : null;
    if (prof && prof.isAvailable && prof.status === 'approved') {
      startPolling();
    }

    SafeHer.router.onShow('volunteers', function() {
      render(false);
    });

    SafeHer.router.onShow('home', function() {
      var p = SafeHer.api ? SafeHer.api.getVolunteerProfile() : null;
      if (p && p.isAvailable && p.status === 'approved') {
        startPolling();
      }
      updateHomeVolunteerCount();
    });
  }

  return {
    init: init,
    render: render,
    toggleAvailable: toggleAvailable,
    refreshVolunteerLocation: refreshVolunteerLocation,
    enablePushForVolunteer: enablePushForVolunteer,
    promptSafeConfirm: promptSafeConfirm,
    cancelSafeConfirm: cancelSafeConfirm,
    confirmSafeComing: confirmSafeComing,
    completeActiveRequest: completeActiveRequest,
    respondComing: promptSafeConfirm,
    respondCantContinue: respondCantContinue,
    openAlertFromBanner: openAlertFromBanner,
    respondComingFromModal: respondComingFromModal,
    declineFromModal: declineFromModal,
    closeEmergencyModal: hideEmergencyModal,
    respondCantHelp: respondCantHelp,
    simulateNearbyAlert: simulateNearbyAlert,
    reverify: reverify,
    saveNote: saveNote,
    startPolling: startPolling,
    stopPolling: stopPolling
  };
})();
