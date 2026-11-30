// js/timer.js – Safe Timer with circular countdown ring, localStorage persistence, and auto-SOS
//
// Note: In mobile browsers, timers can pause when the screen is locked or browser is minimized.
// Real-time background server-side monitoring requires a backend service.

SafeHer.timer = (function() {
  var timerInterval = null;
  var currentTimer = null;
  var CIRCUMFERENCE = 552.92; // 2 * PI * 88

  function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatTime(totalSecs) {
    var s = Math.max(0, Math.floor(totalSecs));
    var hours = Math.floor(s / 3600);
    var mins = Math.floor((s % 3600) / 60);
    var secs = s % 60;

    var mm = (mins < 10 ? '0' : '') + mins;
    var ss = (secs < 10 ? '0' : '') + secs;

    if (hours > 0) {
      var hh = (hours < 10 ? '0' : '') + hours;
      return hh + ':' + mm + ':' + ss;
    }
    return mm + ':' + ss;
  }

  function updateRingProgress(remaining, total) {
    var ring = document.getElementById('timer-ring-progress');
    if (!ring || total <= 0) return;

    var frac = Math.max(0, Math.min(1, remaining / total));
    var offset = CIRCUMFERENCE * (1 - frac);
    ring.style.strokeDashoffset = offset;
  }

  function populateContactsSelect(selectedId) {
    var select = document.getElementById('timer-contact-select');
    if (!select) return;

    var contacts = (SafeHer.api && SafeHer.api.getContacts) ? SafeHer.api.getContacts() : [];
    var html = '<option value="all">All Trusted Contacts (' + contacts.length + ')</option>';

    for (var i = 0; i < contacts.length; i++) {
      var c = contacts[i];
      var label = c.name + (c.relation ? ' (' + c.relation + ')' : '');
      var isSel = (selectedId && String(selectedId) === String(c.id)) ? ' selected' : '';
      html += '<option value="' + escapeHtml(c.id) + '"' + isSel + '>' + escapeHtml(label) + '</option>';
    }

    select.innerHTML = html;
  }

  function showSetupView() {
    var setupEl = document.getElementById('timer-setup-view');
    var runningEl = document.getElementById('timer-running-view');
    if (setupEl) setupEl.style.display = 'block';
    if (runningEl) runningEl.style.display = 'none';
    populateContactsSelect();
  }

  function showRunningView() {
    var setupEl = document.getElementById('timer-setup-view');
    var runningEl = document.getElementById('timer-running-view');
    if (setupEl) setupEl.style.display = 'none';
    if (runningEl) runningEl.style.display = 'block';
  }

  function setPresetMinutes(mins) {
    var input = document.getElementById('timer-custom-minutes');
    if (input) input.value = mins;

    var chips = document.querySelectorAll('.timer-chip');
    chips.forEach(function(chip) {
      var cMins = parseInt(chip.dataset.mins, 10);
      chip.classList.toggle('active', cMins === mins);
    });
  }

  function start() {
    var input = document.getElementById('timer-custom-minutes');
    var mins = input ? parseInt(input.value, 10) : 15;

    if (!mins || isNaN(mins) || mins <= 0) {
      SafeHer.toast('Please choose a valid duration in minutes');
      return;
    }

    var contactSelect = document.getElementById('timer-contact-select');
    var contactId = contactSelect ? contactSelect.value : 'all';
    var contactName = 'All Trusted Contacts';

    if (contactId !== 'all' && contactSelect && contactSelect.selectedIndex >= 0) {
      contactName = contactSelect.options[contactSelect.selectedIndex].text;
    }

    var totalSeconds = mins * 60;
    var targetTime = Date.now() + totalSeconds * 1000;

    currentTimer = {
      minutes: mins,
      totalSeconds: totalSeconds,
      targetTime: targetTime,
      contactId: contactId,
      contactName: contactName,
      status: 'running'
    };

    if (SafeHer.api && SafeHer.api.setSafeTimer) {
      SafeHer.api.setSafeTimer(currentTimer, function(err, saved) {
        if (!err && saved && saved.backendTimerId && currentTimer) {
          currentTimer.backendTimerId = saved.backendTimerId;
        }
      });
    }

    SafeHer.toast('Safe Timer started for ' + mins + 'm');
    beginCountdown();
  }

  function beginCountdown() {
    clearInterval(timerInterval);
    showRunningView();

    var displayEl = document.getElementById('timer-countdown-display');
    var contactInfoEl = document.getElementById('timer-running-contact');
    var expiryInfoEl = document.getElementById('timer-running-expiry');

    if (contactInfoEl) {
      contactInfoEl.textContent = 'Alerting: ' + (currentTimer.contactName || 'All Contacts');
    }

    if (expiryInfoEl) {
      var expiryDate = new Date(currentTimer.targetTime);
      expiryInfoEl.textContent = 'SOS activates at ' + expiryDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }

    var allContacts = (SafeHer.api && SafeHer.api.getContacts ? SafeHer.api.getContacts() : []) || [];
    var timerContacts = allContacts;
    if (currentTimer.contactId && currentTimer.contactId !== 'all') {
      timerContacts = allContacts.filter(function(c) {
        return String(c.id) === String(currentTimer.contactId);
      });
      if (timerContacts.length === 0) timerContacts = allContacts;
    }

    var statusEl = document.getElementById('timer-delivery-status');
    if (statusEl && SafeHer.deliveryTracker && SafeHer.deliveryTracker.mount) {
      SafeHer.deliveryTracker.mount({
        containerId: 'timer-delivery-status',
        contacts: timerContacts,
        isEscortOrTimer: true,
        isOffline: !navigator.onLine,
        messageText: 'SafeHer Safe Timer is active. SOS will trigger automatically if not stopped safely.',
        eventKeyPrefix: 'timer:'
      });
    }

    function tick() {
      if (!currentTimer) {
        clearInterval(timerInterval);
        return;
      }

      var remaining = Math.round((currentTimer.targetTime - Date.now()) / 1000);

      if (remaining <= 0) {
        clearInterval(timerInterval);
        timerInterval = null;

        if (displayEl) displayEl.textContent = '00:00';
        updateRingProgress(0, currentTimer.totalSeconds);

        if (SafeHer.api && SafeHer.api.clearSafeTimer) {
          SafeHer.api.clearSafeTimer();
        }
        currentTimer = null;

        showSetupView();
        SafeHer.toast('Safe Timer expired! Starting SOS...');

        // Automatically start the SOS countdown
        SafeHer.router.go('home');
        if (SafeHer.sos && SafeHer.sos.startCountdown) {
          SafeHer.sos.startCountdown();
        }
        return;
      }

      if (displayEl) displayEl.textContent = formatTime(remaining);
      updateRingProgress(remaining, currentTimer.totalSeconds);
    }

    tick();
    timerInterval = setInterval(tick, 1000);
  }

  function cancel() {
    if (SafeHer.pin && SafeHer.pin.askPin) {
      SafeHer.pin.askPin(
        function() {
          performCancel();
        },
        function(reason) {
          if (reason !== 'cancelled') {
            SafeHer.toast('Incorrect PIN. Safe Timer continues running.');
          }
        }
      );
    } else {
      performCancel();
    }
  }

  function performCancel() {
    clearInterval(timerInterval);
    timerInterval = null;

    if (SafeHer.deliveryTracker) {
      SafeHer.deliveryTracker.stopAll();
    }

    if (SafeHer.api && SafeHer.api.clearSafeTimer) {
      SafeHer.api.clearSafeTimer();
    }
    currentTimer = null;

    showSetupView();
    SafeHer.toast('Safe Timer stopped safely');
  }

  function checkSavedTimer() {
    if (!SafeHer.api || !SafeHer.api.getSafeTimer) return;

    var saved = SafeHer.api.getSafeTimer();
    if (saved && saved.targetTime && saved.status === 'running') {
      var remaining = Math.round((saved.targetTime - Date.now()) / 1000);
      if (remaining > 0) {
        currentTimer = saved;
        beginCountdown();
      } else {
        SafeHer.api.clearSafeTimer();
        currentTimer = null;
        showSetupView();
        SafeHer.toast('Safe Timer expired while away! Starting SOS...');
        SafeHer.router.go('home');
        if (SafeHer.sos && SafeHer.sos.startCountdown) {
          SafeHer.sos.startCountdown();
        }
      }
    } else {
      if (!currentTimer) {
        showSetupView();
        if (SafeHer.api && SafeHer.api.getActiveTimer) {
          SafeHer.api.getActiveTimer(function(err, active) {
            if (!err && active && active.deadline) {
              var target = new Date(active.deadline).getTime();
              var rem = Math.round((target - Date.now()) / 1000);
              if (rem > 0) {
                currentTimer = {
                  minutes: Math.ceil(rem / 60),
                  totalSeconds: rem,
                  targetTime: target,
                  contactId: active.contact_id,
                  contactName: 'Contact #' + active.contact_id,
                  backendTimerId: active.id,
                  status: 'running'
                };
                SafeHer.api.setSafeTimer(currentTimer);
                beginCountdown();
              }
            }
          });
        }
      }
    }
  }

  function shareWhatsApp() {
    if (!currentTimer) {
      SafeHer.toast('Start a Safe Timer first');
      return;
    }
    var user = (SafeHer.api && SafeHer.api.getUser) ? SafeHer.api.getUser() : {};
    var userName = (user && (user.name || user.full_name)) ? (user.name || user.full_name) : 'SafeHer User';
    var expiryDate = new Date(currentTimer.targetTime);
    var expiryStr = expiryDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    var loc = SafeHer.getLastLocation ? SafeHer.getLastLocation() : null;
    var locLine = loc ? ('\n📍 Current Location: https://www.google.com/maps?q=' + loc.lat + ',' + loc.lng) : '';
    var msg = '⏱️ *SafeHer Safe Timer Active*\n\n*' + userName + '* set a *' + currentTimer.minutes + '-min* safety check-in timer (deadline: ' + expiryStr + ').\nIf I do not confirm I am safe by ' + expiryStr + ', please check on me immediately!' + locLine;

    var allContacts = (SafeHer.api && SafeHer.api.getContacts ? SafeHer.api.getContacts() : []) || [];
    var targetPhone = '';
    if (currentTimer.contactId && currentTimer.contactId !== 'all') {
      for (var i = 0; i < allContacts.length; i++) {
        if (String(allContacts[i].id) === String(currentTimer.contactId) && allContacts[i].phone) {
          targetPhone = allContacts[i].phone;
          break;
        }
      }
    }
    if (!targetPhone && allContacts.length > 0 && allContacts[0].phone) {
      targetPhone = allContacts[0].phone;
    }

    if (SafeHer.openWhatsApp) {
      SafeHer.openWhatsApp(targetPhone, msg);
    } else {
      window.open('https://api.whatsapp.com/send?text=' + encodeURIComponent(msg), '_blank');
    }
  }

  function init() {
    SafeHer.router.onShow('safe-timer', function() {
      checkSavedTimer();
    });

    // Check timer on page startup
    checkSavedTimer();
  }

  return {
    init: init,
    start: start,
    cancel: cancel,
    shareWhatsApp: shareWhatsApp,
    setPresetMinutes: setPresetMinutes,
    getCurrentTimer: function() { return currentTimer; }
  };
})();
