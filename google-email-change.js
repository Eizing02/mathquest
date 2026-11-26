var studentGoogleEmailChange = null;
var teacherGoogleEmailInbox = null;
var googleEmailDate = new Intl.DateTimeFormat('th-TH', {
  timeZone: 'Asia/Bangkok', dateStyle: 'medium', timeStyle: 'short'
});

function formatGoogleEmailDate(value) {
  var date = safeDate(value);
  return date ? googleEmailDate.format(date) + ' น.' : '';
}

function googleEmailChangeMessage(error) {
  var message = error && (error.message || error.code) || String(error || '');
  var messages = {
    ACTIVE_SESSION: 'ยังมีคาบเปิดอยู่สำหรับห้องนี้ กรุณาปิดคาบก่อนอนุมัติ',
    REQUEST_EXPIRED: 'คำขอนี้หมดอายุแล้ว กรุณาให้นักเรียนส่งคำขอใหม่',
    REQUEST_CHANGED: 'สถานะคำขอนี้เปลี่ยนแล้ว กรุณาปิดหน้าต่างและตรวจรายการล่าสุด',
    LINK_STATE_CHANGED: 'ข้อมูลบัญชีเปลี่ยนหลังส่งคำขอ กรุณาตรวจสอบกับนักเรียนอีกครั้ง',
    LINK_NO_LONGER_OCCUPIED: 'ข้อมูลการผูกรหัสเปลี่ยนแล้ว กรุณาย้อนกลับและตรวจสอบรหัสอีกครั้ง',
    GOOGLE_ACCOUNT_ALREADY_LINKED: 'บัญชี Google นี้ผูกกับรหัสนักเรียนอยู่แล้ว กรุณาตรวจสอบบัญชีที่กำลังใช้'
  };
  if (messages[message]) return messages[message];
  if (error && (error.code === 'PGRST202' || error.code === '42883')) {
    return 'ระบบคำขอเปลี่ยนอีเมลยังไม่ได้เปิดใช้งาน กรุณาติดต่อผู้ดูแล';
  }
  if (message.indexOf('สิทธิ์ครูหมดอายุ') !== -1) return 'สิทธิ์จัดการคำขอหมดอายุ กรุณาเข้าสู่ระบบใหม่';
  if (/abort|timeout/i.test(message)) return 'เชื่อมต่อไม่ได้ กรุณาตรวจอินเทอร์เน็ตแล้วลองอีกครั้ง';
  return googleAuthMessage(error);
}

function googleEmailChangeRpc(name, args) {
  var query = getSupabase().rpc(name, args);
  if (typeof query.abortSignal === 'function' && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    query = query.abortSignal(AbortSignal.timeout(10000));
  }
  return runQuery(query);
}

async function studentGoogleEmailRpc(action, args) {
  var result;
  try { result = await googleEmailChangeRpc('mq_google_email_change', Object.assign({ p_action: action }, args)); }
  catch (error) { throw new Error(googleEmailChangeMessage(error)); }
  if (!result || !result.ok) throw new Error(googleEmailChangeMessage(result && result.code));
  return result.request || null;
}

async function getApprovedGoogleEmailChange(account) {
  try {
    var request = await studentGoogleEmailRpc('status');
    if (request && request.status === 'approved' && request.student_id === account.id && request.email === account.email) return request;
  } catch (_) {
    // A notice must not block a linked student from signing in.
  }
  return null;
}

function activeStudentGoogleEmailChange(run) {
  return run && run === studentGoogleEmailChange && run.account === googleAccount && !isGuestMode();
}

function stopStudentGoogleEmailChange() {
  if (studentGoogleEmailChange) clearInterval(studentGoogleEmailChange.timer);
  studentGoogleEmailChange = null;
  document.getElementById('googleEmailChange').hidden = true;
  document.getElementById('googleEmailChange').removeAttribute('aria-busy');
  document.getElementById('googleLinkForm').hidden = false;
}

function startStudentGoogleEmailChange(account, request) {
  var run = { account: account, view: 'form', code: '', request: null, busy: false, reading: false };
  studentGoogleEmailChange = run;
  if (request) showStudentGoogleEmailRequest(run, request);
  else refreshStudentGoogleEmailChange(run, false);
}

function showGoogleEmailChangeConflict(code) {
  var run = studentGoogleEmailChange;
  if (!activeStudentGoogleEmailChange(run) || run.account.state !== 'unlinked') return false;
  run.code = code;
  renderStudentGoogleEmailChange(run, 'conflict');
  return true;
}

function setStudentGoogleEmailError(message) {
  var error = document.getElementById('googleEmailChangeError');
  error.textContent = message || '';
  error.hidden = !message;
}

function renderStudentGoogleEmailChange(run, view) {
  var request = run.request;
  var messages = {
    conflict: ['รหัสนักเรียนนี้เชื่อมกับบัญชี Google อื่นแล้ว',
      'ตรวจรหัสอีกครั้ง หรือส่งคำขอให้ครูช่วยเปลี่ยนบัญชีที่เชื่อมไว้', 'ขอเปลี่ยนอีเมล'],
    confirm: ['ยืนยันอีเมลใหม่', 'รหัสนักเรียนด้านล่างจะใช้กับบัญชี Google ที่แสดงด้านบนหลังครูอนุมัติ', 'ยืนยันส่งคำขอ'],
    pending: ['กำลังรอครูอนุมัติ', 'ส่งคำขอแล้ว คุณกลับมาเช็กสถานะได้ด้วยบัญชี Google นี้', 'ตรวจสอบสถานะ'],
    approved: ['เปลี่ยนอีเมลสำเร็จ', 'ใช้บัญชีนี้เข้าเรียนและดูข้อมูลนักเรียนเดิมได้แล้ว', 'เข้าสู่หน้าของฉัน'],
    rejected: ['ครูไม่อนุมัติคำขอ', 'ติดต่อครูเพื่อตรวจสอบข้อมูลก่อนส่งคำขอใหม่', 'กลับไปกรอกรหัส'],
    expired: ['คำขอหมดอายุแล้ว', 'กรอกรหัสนักเรียนอีกครั้งเพื่อส่งคำขอใหม่', 'กลับไปกรอกรหัส'],
    superseded: ['คำขอนี้ปิดแล้ว', 'ข้อมูลบัญชีที่เชื่อมอาจเปลี่ยนไป กรุณาตรวจสอบกับครู', 'กลับไปกรอกรหัส']
  };
  run.view = view;
  var content = messages[view];
  var section = document.getElementById('googleEmailChange');
  var title = document.getElementById('googleEmailChangeTitle');
  document.getElementById('googleLinkTitle').textContent = 'เปลี่ยนอีเมล';
  document.getElementById('googleLinkForm').hidden = true;
  title.textContent = content[0];
  document.getElementById('googleEmailChangeText').textContent = content[1];
  document.getElementById('googleEmailChangeNext').textContent = content[2];
  document.getElementById('googleEmailChangeBack').hidden = view !== 'conflict' && view !== 'confirm';
  document.getElementById('googleEmailChangeDetails').hidden = view === 'conflict';
  document.getElementById('googleEmailChangeCode').textContent = request ? request.student_id : run.code;
  document.getElementById('googleEmailChangeDates').hidden = !request;
  document.getElementById('googleEmailChangeSent').textContent = request ? formatGoogleEmailDate(request.created_at) : '';
  document.getElementById('googleEmailChangeExpiry').hidden = view !== 'pending';
  document.getElementById('googleEmailChangeExpires').textContent = request ? formatGoogleEmailDate(request.expires_at) : '';
  document.getElementById('googleEmailChangeLive').textContent = '';
  setStudentGoogleEmailError('');
  section.hidden = false;
  title.focus();
}

function showStudentGoogleEmailRequest(run, request) {
  if (request.email !== run.account.email) return;
  if (run.request && run.request.id === request.id && run.view === request.status) return;
  clearInterval(run.timer);
  run.request = request;
  renderStudentGoogleEmailChange(run, request.status);
  if (request.status === 'pending') {
    run.timer = setInterval(function() {
      if (!document.hidden) refreshStudentGoogleEmailChange(run, false);
    }, 30000);
  }
}

function backGoogleEmailChange() {
  var run = studentGoogleEmailChange;
  if (!activeStudentGoogleEmailChange(run) || run.busy) return;
  if (run.view === 'confirm') {
    renderStudentGoogleEmailChange(run, 'conflict');
  } else if (run.view === 'conflict') {
    openGoogleEmailCodeForm(run);
  }
}

function openGoogleEmailCodeForm(run) {
  run.view = 'form';
  run.request = null;
  document.getElementById('googleLinkTitle').textContent = 'เชื่อมรหัสนักเรียน';
  document.getElementById('googleEmailChange').hidden = true;
  document.getElementById('googleLinkForm').hidden = false;
  editGoogleStudentCode();
}

function setStudentGoogleEmailBusy(run, busy) {
  run.busy = busy;
  var section = document.getElementById('googleEmailChange');
  var next = document.getElementById('googleEmailChangeNext');
  section.setAttribute('aria-busy', String(busy));
  next.disabled = busy;
  document.getElementById('googleEmailChangeBack').disabled = busy;
  if (busy) {
    run.busyView = run.view;
    run.buttonLabel = next.textContent;
    next.textContent = run.view === 'confirm' ? 'กำลังส่งคำขอ…'
      : run.view === 'pending' ? 'กำลังตรวจสอบ…' : 'กำลังโหลด…';
  } else if (run.view === run.busyView) {
    next.textContent = run.buttonLabel;
  }
}

async function refreshStudentGoogleEmailChange(run, manual) {
  if (!activeStudentGoogleEmailChange(run) || run.busy || run.reading) return;
  var view = run.view;
  if (view !== 'form' && view !== 'pending') return;
  run.reading = true;
  if (manual) {
    setStudentGoogleEmailBusy(run, true);
    setStudentGoogleEmailError('');
  }
  try {
    var request = await studentGoogleEmailRpc('status', run.request ? { p_request_id: run.request.id } : undefined);
    if (!activeStudentGoogleEmailChange(run) || view !== run.view || googleLinkBusy || googleLinkPreview) return;
    if (!request && view === 'pending') request = Object.assign({}, run.request, { status: 'superseded' });
    if (request) showStudentGoogleEmailRequest(run, request);
    if (manual && run.view === 'pending') document.getElementById('googleEmailChangeLive').textContent = 'คำขอยังรอครูอนุมัติ';
  } catch (error) {
    if (manual && activeStudentGoogleEmailChange(run)) setStudentGoogleEmailError(error.message);
  } finally {
    run.reading = false;
    if (manual && activeStudentGoogleEmailChange(run)) setStudentGoogleEmailBusy(run, false);
  }
}

async function continueGoogleEmailChange() {
  var run = studentGoogleEmailChange;
  if (!activeStudentGoogleEmailChange(run) || run.busy) return;
  if (run.view === 'conflict') { renderStudentGoogleEmailChange(run, 'confirm'); return; }
  if (run.view === 'pending') { await refreshStudentGoogleEmailChange(run, true); return; }

  setStudentGoogleEmailBusy(run, true);
  setStudentGoogleEmailError('');
  try {
    if (run.view === 'confirm') {
      var request = await studentGoogleEmailRpc('submit', { p_student_code: run.code });
      if (activeStudentGoogleEmailChange(run) && request) showStudentGoogleEmailRequest(run, request);
    } else if (run.request) {
      await studentGoogleEmailRpc('acknowledge', { p_request_id: run.request.id });
      if (!activeStudentGoogleEmailChange(run)) return;
      if (run.view === 'approved') {
        window.location.replace(window.location.origin + window.location.pathname);
      } else {
        document.getElementById('googleStudentCode').value = run.request.student_id;
        openGoogleEmailCodeForm(run);
      }
    }
  } catch (error) {
    if (activeStudentGoogleEmailChange(run)) setStudentGoogleEmailError(error.message);
  } finally {
    if (activeStudentGoogleEmailChange(run)) setStudentGoogleEmailBusy(run, false);
  }
}

function googleEmailInboxRpc(action, args) {
  return googleEmailChangeRpc('mq_teacher_google_email_changes', Object.assign(teacherTokenArgs(), { p_action: action }, args));
}

function activeGoogleEmailInbox(run) {
  return run && run === teacherGoogleEmailInbox && CU.role === 'TEACHER' && isGoogleLoginActive() && run.token === teacherAdminToken;
}

function startGoogleEmailInbox() {
  stopGoogleEmailInbox();
  if (CU.role !== 'TEACHER' || !isGoogleLoginActive() || !teacherAdminToken) return;
  var run = { token: teacherAdminToken, client: getSupabase(), data: null, page: 0, latest: 0, seen: new Set() };
  teacherGoogleEmailInbox = run;
  document.getElementById('teacher-tab-email-changes').hidden = false;
  run.timer = setInterval(refreshGoogleEmailOnReturn, 35000);
  refreshGoogleEmailInbox();
  subscribeGoogleEmailInbox(run);
}

function stopGoogleEmailInbox() {
  var run = teacherGoogleEmailInbox;
  teacherGoogleEmailInbox = null;
  if (run) {
    clearInterval(run.timer);
    clearTimeout(run.queued);
    clearTimeout(run.toastTimer);
    if (run.channel) Promise.resolve(run.client.removeChannel(run.channel)).catch(function() {});
  }
  document.getElementById('teacher-tab-email-changes').hidden = true;
  document.getElementById('googleEmailInboxList').replaceChildren();
  document.getElementById('googleEmailInboxPagination').hidden = true;
  setGoogleEmailInboxStatus('');
  setGoogleEmailInboxFeedback('');
  dismissGoogleEmailInboxToast(false);
  updateGoogleEmailInboxCount(0);
}

async function subscribeGoogleEmailInbox(run) {
  if (typeof run.client.channel !== 'function') return;
  try {
    if (run.client.realtime && typeof run.client.realtime.setAuth === 'function') await run.client.realtime.setAuth();
    if (!activeGoogleEmailInbox(run)) return;
    run.channel = run.client.channel('mq:google-email-changes', { config: { private: true } })
      .on('broadcast', { event: 'requests_changed' }, function() { queueGoogleEmailInbox(run); })
      .subscribe(function(status) { if (status === 'SUBSCRIBED') queueGoogleEmailInbox(run); });
  } catch (_) {
    // The visible-tab refresh runs even when Realtime is unavailable.
  }
}

function queueGoogleEmailInbox(run) {
  if (!activeGoogleEmailInbox(run)) return;
  clearTimeout(run.queued);
  run.queued = setTimeout(function() {
    if (activeGoogleEmailInbox(run) && !document.hidden) refreshGoogleEmailInbox();
  }, 160);
}

function refreshGoogleEmailOnReturn() {
  if (document.hidden) return;
  if (activeGoogleEmailInbox(teacherGoogleEmailInbox)) refreshGoogleEmailInbox();
  if (activeStudentGoogleEmailChange(studentGoogleEmailChange)) refreshStudentGoogleEmailChange(studentGoogleEmailChange, false);
}

function updateGoogleEmailInboxCount(count) {
  ['googleEmailNavCount', 'googleEmailTabCount'].forEach(function(id) {
    var badge = document.getElementById(id);
    badge.textContent = count > 99 ? '99+' : String(count);
    badge.classList.toggle('hidden', count === 0);
  });
  var menu = document.getElementById('teacher-tab-manual');
  if (count) menu.setAttribute('aria-label', 'นักเรียน มีคำขอเปลี่ยนอีเมลรออนุมัติ ' + count + ' รายการ');
  else menu.removeAttribute('aria-label');
}

function setGoogleEmailInboxStatus(message, error) {
  var status = document.getElementById('googleEmailInboxStatus');
  if (status.textContent !== message) status.textContent = message;
  status.classList.toggle('is-error', !!error);
}

function setGoogleEmailInboxFeedback(message) {
  var feedback = document.getElementById('googleEmailInboxFeedback');
  feedback.textContent = message;
  feedback.hidden = !message;
}

async function refreshGoogleEmailInbox() {
  var run = teacherGoogleEmailInbox;
  if (!activeGoogleEmailInbox(run)) return;
  if (run.loading) { run.refreshAgain = true; return; }
  run.loading = true;
  if (!run.data) setGoogleEmailInboxStatus('กำลังโหลดคำขอ...');
  var page = run.page;
  try {
    var head = await googleEmailInboxRpc('list', { p_page: 0 });
    if (!activeGoogleEmailInbox(run)) return;
    if (!head || !head.ok || !Array.isArray(head.requests)) throw new Error('REQUEST_CHANGED');
    updateGoogleEmailInboxCount(head.count);
    var additions = head.requests.filter(function(row) {
      var created = Date.parse(row.created_at);
      return run.ready && created >= run.latest && !run.seen.has(row.id);
    });
    if (additions.length) showGoogleEmailInboxToast(run, additions.length);
    head.requests.forEach(function(row) {
      run.latest = Math.max(run.latest, Date.parse(row.created_at));
      run.seen.add(row.id);
    });
    run.ready = true;
    var data = page && head.count > head.page_size ? await googleEmailInboxRpc('list', { p_page: page }) : head;
    if (!activeGoogleEmailInbox(run) || run.page !== page) return;
    run.data = data;
    run.page = data.page;
    renderGoogleEmailInbox(run);
  } catch (error) {
    if (activeGoogleEmailInbox(run)) setGoogleEmailInboxStatus(googleEmailChangeMessage(error), true);
  } finally {
    run.loading = false;
    if (run.refreshAgain && activeGoogleEmailInbox(run)) {
      run.refreshAgain = false;
      queueGoogleEmailInbox(run);
    }
  }
}

function renderGoogleEmailInbox(run) {
  var data = run.data;
  var list = document.getElementById('googleEmailInboxList');
  var key = JSON.stringify(data.requests);
  setGoogleEmailInboxStatus(data.count ? 'รออนุมัติ ' + data.count + ' รายการ' : 'ยังไม่มีคำขอรออนุมัติ');
  if (run.rendered !== key) {
    var focused = list.contains(document.activeElement) && document.activeElement.dataset;
    list.innerHTML = data.requests.map(function(row) {
      var id = escHtml(row.id);
      return '<li class="google-email-request"><div class="google-email-request-data"><h3>' + escHtml(row.student_name) + '</h3>' +
        '<p class="google-email-request-meta">รหัส ' + escHtml(row.student_id) + ' · ชั้น ' + escHtml(row.grade) + '</p>' +
        '<p class="google-email-request-address"><span>อีเมลใหม่</span> <bdi>' + escHtml(row.email) + '</bdi></p>' +
        '<p class="google-email-request-meta">ส่งเมื่อ ' + escHtml(formatGoogleEmailDate(row.created_at)) +
        ' · หมดอายุ ' + escHtml(formatGoogleEmailDate(row.expires_at)) + '</p>' +
        (row.same_student ? '<p class="google-email-request-warning">รหัสนี้มีคำขอจากหลายบัญชี</p>' : '') + '</div>' +
        '<div class="google-email-request-actions"><button type="button" class="btn btn-outline-secondary" data-email-request="' + id +
        '" data-email-decision="reject">ปฏิเสธ</button><button type="button" class="btn btn-primary-action" data-email-request="' + id +
        '" data-email-decision="approve">อนุมัติ</button></div></li>';
    }).join('');
    if (focused && !document.getElementById('tab-email-changes').hidden) {
      var replacement = Array.from(list.querySelectorAll('[data-email-request]')).find(function(button) {
        return button.dataset.emailRequest === focused.emailRequest && button.dataset.emailDecision === focused.emailDecision;
      });
      (replacement || document.getElementById('googleEmailInboxTitle')).focus({ preventScroll: true });
    }
    run.rendered = key;
  }
  var pages = Math.max(1, Math.ceil(data.count / data.page_size));
  document.getElementById('googleEmailInboxPagination').hidden = pages < 2;
  document.getElementById('googleEmailInboxPage').textContent = 'หน้า ' + (data.page + 1) + ' / ' + pages;
  document.getElementById('googleEmailInboxPrev').disabled = data.page === 0;
  document.getElementById('googleEmailInboxNext').disabled = data.page + 1 >= pages;
}

function pageGoogleEmailInbox(delta) {
  var run = teacherGoogleEmailInbox;
  if (!activeGoogleEmailInbox(run) || !run.data || run.loading) return;
  run.page = Math.max(0, run.page + delta);
  refreshGoogleEmailInbox();
}

function showGoogleEmailInboxToast(run, count) {
  var toast = document.getElementById('googleEmailInboxToast');
  var message = count === 1 ? 'มีคำขอเปลี่ยนอีเมลใหม่' : 'มีคำขอเปลี่ยนอีเมลใหม่ ' + count + ' รายการ';
  document.getElementById('googleEmailInboxToastText').textContent = message;
  document.getElementById('googleEmailInboxAnnouncement').textContent = message;
  toast.hidden = false;
  clearTimeout(run.toastTimer);
  run.toastTimer = setTimeout(function() {
    if (!window.matchMedia('(max-width: 768px)').matches && !toast.contains(document.activeElement)) dismissGoogleEmailInboxToast(false);
  }, 12000);
}

function dismissGoogleEmailInboxToast(restoreFocus) {
  if (teacherGoogleEmailInbox) clearTimeout(teacherGoogleEmailInbox.toastTimer);
  var toast = document.getElementById('googleEmailInboxToast');
  var focused = toast.contains(document.activeElement);
  toast.hidden = true;
  document.getElementById('googleEmailInboxAnnouncement').textContent = '';
  if (restoreFocus && focused) document.getElementById('teacher-tab-manual').focus();
}

function openGoogleEmailInbox() {
  if (!activeGoogleEmailInbox(teacherGoogleEmailInbox)) return;
  dismissGoogleEmailInboxToast(false);
  teacherGoogleEmailInbox.page = 0;
  switchTab('email-changes');
  var title = document.getElementById('googleEmailInboxTitle');
  title.focus({ preventScroll: true });
  title.scrollIntoView({ block: 'nearest' });
}

async function handleGoogleEmailReview(event) {
  var button = event.target.closest('button[data-email-request]');
  var run = teacherGoogleEmailInbox;
  if (!button || !activeGoogleEmailInbox(run) || !run.data || run.deciding) return;
  var row = run.data.requests.find(function(request) { return request.id === button.dataset.emailRequest; });
  if (!row) return;
  var approve = button.dataset.emailDecision === 'approve';
  run.deciding = true;
  setGoogleEmailInboxFeedback('');
  try {
    var decision = await Swal.fire({
      title: approve ? 'อนุมัติเปลี่ยนอีเมล' : 'ปฏิเสธคำขอเปลี่ยนอีเมล',
      html: '<dl class="google-link-details google-email-review-details">' +
        '<div><dt>นักเรียน</dt><dd>' + escHtml(row.student_name) + '</dd></div>' +
        '<div><dt>รหัส / ชั้น</dt><dd>' + escHtml(row.student_id) + ' · ' + escHtml(row.grade) + '</dd></div>' +
        '<div><dt>อีเมลใหม่</dt><dd><bdi>' + escHtml(row.email) + '</bdi></dd></div></dl>',
      input: approve ? 'checkbox' : undefined,
      inputPlaceholder: 'ฉันตรวจสอบตัวตนของนักเรียนแล้ว',
      inputValidator: function(value) { if (approve && !value) return 'กรุณายืนยันว่าได้ตรวจสอบตัวตนนักเรียน'; },
      showCancelButton: true, cancelButtonText: 'ยกเลิก',
      confirmButtonText: approve ? 'ยืนยันอนุมัติ' : 'ยืนยันปฏิเสธ',
      confirmButtonColor: approve ? UI_COLOR_PRIMARY : UI_COLOR_DANGER,
      showLoaderOnConfirm: true,
      allowOutsideClick: function() { return !Swal.isLoading(); },
      allowEscapeKey: function() { return !Swal.isLoading(); },
      preConfirm: async function() {
        try {
          if (!activeGoogleEmailInbox(run)) return false;
          var result = await googleEmailInboxRpc(approve ? 'approve' : 'reject', { p_request_id: row.id });
          if (!result || !result.ok) {
            refreshGoogleEmailInbox();
            Swal.showValidationMessage(googleEmailChangeMessage(result && result.code));
            return false;
          }
          return result;
        } catch (error) {
          Swal.showValidationMessage(googleEmailChangeMessage(error));
          return false;
        }
      }
    });
    if (!activeGoogleEmailInbox(run)) return;
    if (decision.isConfirmed) {
      setGoogleEmailInboxFeedback(approve ? 'อนุมัติการเปลี่ยนอีเมลแล้ว' : 'ปฏิเสธคำขอแล้ว');
      if (!document.getElementById('tab-email-changes').hidden) {
        document.getElementById('googleEmailInboxTitle').focus({ preventScroll: true });
      }
      refreshGoogleEmailInbox();
    }
  } finally {
    run.deciding = false;
  }
}

document.addEventListener('visibilitychange', refreshGoogleEmailOnReturn);
window.addEventListener('online', refreshGoogleEmailOnReturn);
