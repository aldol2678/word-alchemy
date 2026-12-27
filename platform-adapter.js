/* ============================================================
   Word Alchemy × ALDOL Platform Adapter (Offline-first)
   - Guest auto-login via Firebase Anonymous Auth + ALDOL /v1/me
   - Cloud save sync (slot 0) with debounce, optimistic locking & retry
   - Existing local save migration & conflict resolution with backup copy (slot 1 + local)
   - Google account linking (Firebase linkWithPopup + /v1/auth/link)
   - Session -> Score submission with idempotent retry & '등록 확인 중' state
   - In-game Leaderboard (daily / weekly / all)
   ============================================================ */
(function () {
  "use strict";

  const GAME_SLUG = "word-alchemy";
  const DEFAULT_API_BASE = "https://api.aldol.app";
  const FIREBASE_VERSION = "11.6.0";
  const FIREBASE_CONFIG = {
    apiKey: "AIzaSyCNTuuWmWG2ArkOOK3invHV0nK56mz6dfw",
    authDomain: "aldol-platform.firebaseapp.com",
    projectId: "aldol-platform",
    appId: "1:956045242061:web:ca6b0b453bdb134cbd8384"
  };

  const DEVICE_KEY = "daneo-yeongeumsul.device";
  const BACKUP_KEY = "daneo-yeongeumsul.save.conflict-backups";
  const PENDING_SCORES_KEY = "daneo-yeongeumsul.pending-scores";
  const MAX_SCORE = 100000;
  const SYNC_DEBOUNCE_MS = 1500;
  const FETCH_TIMEOUT_MS = 9000;

  function resolveApiBase() {
    try {
      const q = new URLSearchParams(location.search);
      const ov = q.get("aldolApi");
      if (ov && (location.hostname === "localhost" || location.hostname === "127.0.0.1")) {
        return ov.replace(/\/+$/, "");
      }
    } catch (e) { /* ignore */ }
    return DEFAULT_API_BASE;
  }

  const API_BASE = resolveApiBase();

  const P = {
    sdkReady: false,
    online: false,
    offlineReason: "",
    auth: null,
    firebaseUser: null,
    platformUser: null,
    syncState: "idle", // idle | syncing | synced | offline | conflict | error
    syncMessage: "연결 준비 중...",
    lastSyncAt: null,
    syncTimer: null,
    retryTimer: null,
    retryCount: 0,
    dirty: false,
    applyingCloud: false,
    startupSynced: false,
    activeSession: null, // { session_id, nonce, started_at, clientStartedMs }
    sessionPromise: null,
    leaderboardPeriod: "daily",
    leaderboardData: null,
    pendingConflict: null, // { localEnv, cloudEnv, cloudRevision }
    lastScoreStatus: null, // { state: 'ok'|'uncertain'|'submitting', text }
    scoreRetryTimer: null,
    device: null
  };

  function safeStorage() {
    try { return window.localStorage || null; } catch (e) { return null; }
  }

  function randomId() {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
    return "id-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
  }

  function detectDeviceLabel() {
    const ua = navigator.userAgent || "";
    let os = "기기";
    if (/iPhone|iPad|iPod/i.test(ua)) os = "iOS";
    else if (/Android/i.test(ua)) os = "Android";
    else if (/Mac OS X/i.test(ua)) os = "macOS";
    else if (/Windows/i.test(ua)) os = "Windows";
    else if (/Linux/i.test(ua)) os = "Linux";

    let browser = "브라우저";
    if (/Edg\//i.test(ua)) browser = "Edge";
    else if (/Chrome\//i.test(ua) && !/Edg\//i.test(ua)) browser = "Chrome";
    else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) browser = "Safari";
    else if (/Firefox\//i.test(ua)) browser = "Firefox";
    return browser + " · " + os;
  }

  function getDeviceInfo() {
    if (P.device) return P.device;
    const st = safeStorage();
    if (st) {
      try {
        const raw = st.getItem(DEVICE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && parsed.id) {
            P.device = { id: parsed.id, label: parsed.label || detectDeviceLabel() };
            return P.device;
          }
        }
      } catch (e) { /* ignore */ }
    }
    P.device = { id: randomId(), label: detectDeviceLabel() };
    if (st) {
      try { st.setItem(DEVICE_KEY, JSON.stringify(P.device)); } catch (e) { /* ignore */ }
    }
    return P.device;
  }

  function formatKST(isoStr) {
    if (!isoStr) return "시각 정보 없음";
    try {
      const d = new Date(isoStr);
      if (!isFinite(d.getTime())) return String(isoStr);
      return d.toLocaleString("ko-KR", {
        timeZone: "Asia/Seoul",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false
      }) + " KST";
    } catch (e) {
      return String(isoStr);
    }
  }

  function toast(msg) {
    if (typeof window.uiToast === "function") {
      try { window.uiToast(msg); return; } catch (e) { /* ignore */ }
    }
  }

  function el(id) { return document.getElementById(id); }

  function fetchWithTimeout(url, options) {
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS) : null;
    const opts = Object.assign({}, options || {});
    if (ctrl && !opts.signal) opts.signal = ctrl.signal;
    return fetch(url, opts).finally(() => { if (timer) clearTimeout(timer); });
  }

  function loadScript(src, timeoutMs) {
    return new Promise((resolve, reject) => {
      const existing = document.querySelector('script[src="' + src + '"]');
      if (existing && existing.dataset.loaded === "1") { resolve(); return; }
      const s = document.createElement("script");
      s.src = src;
      s.async = true;
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        reject(new Error("Script load timeout: " + src));
      }, timeoutMs || 8000);
      s.onload = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        s.dataset.loaded = "1";
        resolve();
      };
      s.onerror = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(new Error("Script load failed: " + src));
      };
      document.head.appendChild(s);
    });
  }

  function getBridge() {
    return window.__WA_BRIDGE__ || null;
  }

  /* ================= 세이브 봉투 & 요약/지문 ================= */
  function buildLocalEnvelope() {
    const bridge = getBridge();
    if (!bridge) return null;
    const save = bridge.collectSaveData();
    const daily = bridge.getDailyData();
    return {
      schema: "word-alchemy-cloud-v1",
      updatedAt: (save && save.savedAt) || new Date().toISOString(),
      device: getDeviceInfo(),
      save: save,
      daily: daily
    };
  }

  function envelopeHasProgress(env) {
    if (!env || typeof env !== "object") return false;
    const s = env.save || {};
    const hasMain =
      (s.score || 0) > 0 ||
      (s.xp || 0) > 0 ||
      (Array.isArray(s.clearedStages) && s.clearedStages.length > 0) ||
      (Array.isArray(s.discovered) && s.discovered.length > 0) ||
      (Array.isArray(s.comboFound) && s.comboFound.length > 0) ||
      (Array.isArray(s.infFound) && s.infFound.length > 0) ||
      (Array.isArray(s.firstLog) && s.firstLog.length > 0) ||
      (s.stageStars && Object.keys(s.stageStars).length > 0);
    if (hasMain) return true;
    const d = env.daily || {};
    if (d.clears && Object.keys(d.clears).length > 0) return true;
    if (d.modes) {
      for (const m of ["combo", "stage", "riddle", "time"]) {
        const tbl = d.modes[m] || {};
        for (const k of Object.keys(tbl)) {
          if (tbl[k] && tbl[k].cleared) return true;
        }
      }
    }
    return false;
  }

  function envelopeSummary(env) {
    const s = (env && env.save) || {};
    const d = (env && env.daily) || {};
    const dailyDates = new Set(Object.keys(d.clears || {}));
    if (d.modes) {
      ["combo", "stage", "riddle", "time"].forEach((m) => {
        const tbl = d.modes[m] || {};
        Object.keys(tbl).forEach((dt) => {
          if (tbl[dt] && tbl[dt].cleared) dailyDates.add(dt);
        });
      });
    }
    return {
      score: Math.max(0, Math.floor(s.score || 0)),
      xp: Math.max(0, Math.floor(s.xp || 0)),
      cleared: Array.isArray(s.clearedStages) ? s.clearedStages.length : 0,
      discovered: Array.isArray(s.discovered) ? s.discovered.length : 0,
      combos: Array.isArray(s.comboFound) ? s.comboFound.length : 0,
      inf: Array.isArray(s.infFound) ? s.infFound.length : 0,
      dailyDays: dailyDates.size,
      deviceLabel: (env && env.device && env.device.label) || "알 수 없는 기기",
      updatedAt: (env && env.updatedAt) || (s && s.savedAt) || null
    };
  }

  function envelopeFingerprint(env) {
    if (!env || typeof env !== "object") return "empty";
    const s = env.save || {};
    const d = env.daily || {};
    const normObj = {
      score: Math.floor(s.score || 0),
      xp: Math.floor(s.xp || 0),
      stageIdx: Math.floor(s.stageIdx || 0),
      clearedStages: Array.isArray(s.clearedStages) ? s.clearedStages.slice().sort((a, b) => a - b) : [],
      stageStars: s.stageStars || {},
      discovered: Array.isArray(s.discovered) ? s.discovered.slice().sort() : [],
      comboFound: Array.isArray(s.comboFound) ? s.comboFound.slice().sort() : [],
      senseFound: Array.isArray(s.senseFound) ? s.senseFound.slice().sort() : [],
      infFound: Array.isArray(s.infFound) ? s.infFound.slice().sort() : [],
      dailyClears: Object.keys(d.clears || {}).sort(),
      dailyModes: ["combo", "stage", "riddle", "time"].map((m) => {
        const tbl = (d.modes && d.modes[m]) || {};
        return Object.keys(tbl).sort().map((k) => k + ":" + (tbl[k] && tbl[k].cleared ? 1 : 0) + ":" + (tbl[k] && tbl[k].count || 0));
      })
    };
    return JSON.stringify(normObj);
  }

  /* ================= 충돌 백업 사본 관리 (여울 제안) ================= */
  function readLocalBackups() {
    const st = safeStorage();
    if (!st) return [];
    try {
      const raw = st.getItem(BACKUP_KEY);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch (e) { return []; }
  }

  function saveConflictBackup(sourceLabel, envelope) {
    const entry = {
      id: randomId(),
      backedUpAt: new Date().toISOString(),
      source: sourceLabel, // 'local' | 'cloud'
      summary: envelopeSummary(envelope),
      envelope: envelope
    };
    const st = safeStorage();
    if (st) {
      try {
        const list = readLocalBackups();
        list.unshift(entry);
        st.setItem(BACKUP_KEY, JSON.stringify(list.slice(0, 5)));
      } catch (e) { /* ignore quota */ }
    }
    // 클라우드 슬롯 1에도 비동기 백업 (최선 노력)
    if (P.sdkReady && P.online && window.Aldol) {
      (async () => {
        try {
          const existing = await window.Aldol.load(1, { allowMissing: true });
          const rev = existing ? existing.revision : 0;
          await window.Aldol.save(1, {
            schema: "word-alchemy-backup-v1",
            backedUpAt: entry.backedUpAt,
            source: sourceLabel,
            summary: entry.summary,
            envelope: envelope
          }, { expectedRevision: rev });
        } catch (e) { /* 백업 슬롯 실패는 주 흐름을 막지 않음 */ }
      })();
    }
    renderAccountUI();
    return entry;
  }

  /* ================= 보류 점수 큐 (등록 확인 중 + 멱등 재시도) ================= */
  function readPendingScores() {
    const st = safeStorage();
    if (!st) return [];
    try {
      const raw = st.getItem(PENDING_SCORES_KEY);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch (e) { return []; }
  }

  function writePendingScores(list) {
    const st = safeStorage();
    if (!st) return;
    try { st.setItem(PENDING_SCORES_KEY, JSON.stringify(list.slice(0, 20))); } catch (e) { /* ignore */ }
  }

  function upsertPendingScore(item) {
    const list = readPendingScores();
    const idx = list.findIndex((x) => x.idempotency_key === item.idempotency_key);
    if (idx >= 0) list[idx] = item;
    else list.push(item);
    writePendingScores(list);
    renderScoreStatusUI();
  }

  function removePendingScore(idempotencyKey) {
    const list = readPendingScores().filter((x) => x.idempotency_key !== idempotencyKey);
    writePendingScores(list);
    renderScoreStatusUI();
  }

  /* ================= UI 렌더링 ================= */
  function renderAccountUI() {
    const statusBadge = el("aldolAccountBadge");
    const nameEl = el("aldolAccountName");
    const subEl = el("aldolAccountSub");
    const syncEl = el("aldolSyncStatus");
    const linkBtn = el("aldolGoogleLinkBtn");
    const switchBtn = el("aldolGoogleSwitchBtn");
    const syncBtn = el("aldolManualSyncBtn");
    const backupBtn = el("aldolBackupListBtn");
    const editRow = el("aldolNickRow");
    const homePill = el("aldolHomePill");

    const isLinked = !!(
      (P.firebaseUser && !P.firebaseUser.isAnonymous) ||
      (P.platformUser && P.platformUser.is_guest === false)
    );

    if (statusBadge) {
      if (!P.online) {
        statusBadge.textContent = "오프라인 · 로컬 저장";
        statusBadge.className = "aldol-badge offline";
      } else if (isLinked) {
        statusBadge.textContent = "Google 연결됨";
        statusBadge.className = "aldol-badge linked";
      } else {
        statusBadge.textContent = "게스트";
        statusBadge.className = "aldol-badge guest";
      }
    }

    if (homePill) {
      if (!P.online) {
        homePill.textContent = "오프라인 · 로컬 저장";
        homePill.className = "aldol-pill offline";
      } else if (isLinked) {
        homePill.textContent = "Google 연결됨";
        homePill.className = "aldol-pill linked";
      } else {
        homePill.textContent = "게스트 · 클라우드 연동";
        homePill.className = "aldol-pill guest";
      }
    }

    if (nameEl) {
      if (P.platformUser) {
        const dn = P.platformUser.display_name || "연금술사";
        const hd = P.platformUser.handle ? " (@" + P.platformUser.handle + ")" : "";
        nameEl.textContent = dn + hd;
      } else if (P.firebaseUser) {
        nameEl.textContent = P.firebaseUser.displayName || "게스트 연금술사";
      } else {
        nameEl.textContent = "로컬 연금술사";
      }
    }

    if (subEl) {
      if (!P.online) {
        subEl.textContent = P.offlineReason || "플랫폼에 연결할 수 없어요. 이 기기에 안전하게 저장되며, 연결되면 자동으로 동기화돼요.";
      } else if (isLinked) {
        const email = (P.firebaseUser && P.firebaseUser.email) ? P.firebaseUser.email + " · " : "";
        subEl.textContent = email + "다른 기기에서도 같은 Google 계정으로 진행 기록을 이어갈 수 있어요.";
      } else {
        subEl.textContent = "게스트 계정으로 클라우드에 자동 백업 중이에요. Google 계정을 연결하면 기기를 바꿔도 기록을 안전하게 이어갈 수 있어요.";
      }
    }

    if (syncEl) {
      const stateText = {
        idle: "동기화 대기 중",
        syncing: "클라우드 동기화 중...",
        synced: "클라우드 동기화 완료" + (P.lastSyncAt ? " · " + formatKST(P.lastSyncAt) : ""),
        offline: "오프라인 · 로컬 저장 사용 중 (재연결 시 자동 동기화)",
        conflict: "클라우드 저장과 충돌이 있어요 · 선택이 필요해요",
        error: "동기화 일시 오류 · 조용히 재시도 중"
      }[P.syncState] || P.syncMessage;
      syncEl.textContent = stateText;
      syncEl.dataset.state = P.syncState;
    }

    if (linkBtn) {
      linkBtn.hidden = !P.online || isLinked;
    }
    if (switchBtn) {
      // 기본 숨김, credential-already-in-use 발생 시 노출
      if (!switchBtn.dataset.show) switchBtn.hidden = true;
    }
    if (syncBtn) {
      syncBtn.disabled = P.syncState === "syncing";
    }
    if (editRow) {
      editRow.hidden = !P.online;
    }

    const backups = readLocalBackups();
    if (backupBtn) {
      backupBtn.hidden = backups.length === 0;
      backupBtn.textContent = "충돌 백업 사본 (" + backups.length + ")";
    }
  }

  function renderScoreStatusUI() {
    const pending = readPendingScores();
    const uncertainCount = pending.filter((p) => p.status === "uncertain" || p.status === "submitting").length;

    const lbNotice = el("aldolLbPendingNotice");
    if (lbNotice) {
      if (uncertainCount > 0) {
        lbNotice.hidden = false;
        lbNotice.textContent = "등록 확인 중 (" + uncertainCount + "건) — 연결이 복구되면 중복 없이 1회만 자동 반영돼요.";
      } else {
        lbNotice.hidden = true;
      }
    }

    // 클리어 오버레이 배지 갱신
    ["clearScoreStatus", "chScoreStatus"].forEach((id) => {
      const box = el(id);
      if (!box) return;
      if (!P.lastScoreStatus) {
        box.hidden = true;
        return;
      }
      box.hidden = false;
      box.textContent = P.lastScoreStatus.text;
      box.className = "aldol-score-status " + P.lastScoreStatus.state;
    });
  }

  function renderLeaderboardUI() {
    const listEl = el("aldolLeaderboardList");
    const meEl = el("aldolLeaderboardMe");
    if (!listEl) return;

    document.querySelectorAll("[data-lb-period]").forEach((btn) => {
      const on = btn.dataset.lbPeriod === P.leaderboardPeriod;
      btn.classList.toggle("on", on);
      btn.setAttribute("aria-selected", on ? "true" : "false");
    });

    if (!P.online && !P.leaderboardData) {
      listEl.innerHTML = '<div class="aldol-lb-empty">오프라인 상태예요. 연결되면 랭킹을 불러올게요.</div>';
      if (meEl) meEl.hidden = true;
      return;
    }

    if (!P.leaderboardData) {
      listEl.innerHTML = '<div class="aldol-lb-empty">랭킹을 불러오는 중...</div>';
      if (meEl) meEl.hidden = true;
      return;
    }

    const data = P.leaderboardData;
    const entries = Array.isArray(data.entries) ? data.entries : [];
    const me = data.me || null;
    const myId = P.platformUser ? P.platformUser.id : null;

    if (meEl) {
      if (me) {
        meEl.hidden = false;
        meEl.innerHTML =
          '<span class="aldol-lb-me-tag">내 순위</span>' +
          '<b>#' + me.rank + '</b>' +
          '<span class="aldol-lb-name">' + escapeHtml(me.display_name || me.handle || "나") + '</span>' +
          '<b class="aldol-lb-pts">' + Number(me.score || 0).toLocaleString("ko-KR") + '점</b>';
      } else {
        meEl.hidden = false;
        meEl.innerHTML = '<span class="aldol-lb-me-tag">내 순위</span><span>아직 이 기간 기록이 없어요 · 데일리 퍼즐이나 스테이지를 클리어해 등록해 보세요!</span>';
      }
    }

    if (entries.length === 0) {
      listEl.innerHTML = '<div class="aldol-lb-empty">아직 등록된 기록이 없어요. 첫 번째 랭커가 되어보세요!</div>';
      return;
    }

    listEl.innerHTML = entries.map((row) => {
      const isMe = myId && row.user_id === myId;
      const medal = row.rank === 1 ? "🥇" : row.rank === 2 ? "🥈" : row.rank === 3 ? "🥉" : "#" + row.rank;
      const label = row.display_name || (row.handle ? "@" + row.handle : "게스트");
      return (
        '<div class="aldol-lb-row' + (isMe ? " me" : "") + '">' +
          '<span class="aldol-lb-rank">' + medal + '</span>' +
          '<span class="aldol-lb-name">' + escapeHtml(label) + (isMe ? ' <em>(나)</em>' : "") + '</span>' +
          '<b class="aldol-lb-pts">' + Number(row.score || 0).toLocaleString("ko-KR") + '점</b>' +
        '</div>'
      );
    }).join("");
  }

  function escapeHtml(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  /* ================= 충돌 해결 모달 ================= */
  function showConflictModal(localEnv, cloudEnv, cloudRevision) {
    P.pendingConflict = { localEnv, cloudEnv, cloudRevision };
    P.syncState = "conflict";
    renderAccountUI();

    const localSum = envelopeSummary(localEnv);
    const cloudSum = envelopeSummary(cloudEnv);
    const localMs = localSum.updatedAt ? new Date(localSum.updatedAt).getTime() : 0;
    const cloudMs = cloudSum.updatedAt ? new Date(cloudSum.updatedAt).getTime() : 0;
    const cloudNewer = cloudMs >= localMs;

    const localCard = el("aldolConflictLocal");
    const cloudCard = el("aldolConflictCloud");
    if (localCard) {
      localCard.innerHTML =
        '<div class="aldol-cf-head"><strong>이 기기 (로컬 저장)</strong>' +
        (!cloudNewer ? '<span class="aldol-cf-latest">최신 저장</span>' : '') + '</div>' +
        '<div class="aldol-cf-meta">기기: ' + escapeHtml(localSum.deviceLabel) + '</div>' +
        '<div class="aldol-cf-meta">시각: ' + escapeHtml(formatKST(localSum.updatedAt)) + '</div>' +
        '<div class="aldol-cf-stats">점수 <b>' + localSum.score + '</b> · 클리어 <b>' + localSum.cleared + '장</b> · 도감 <b>' + localSum.discovered + '</b> · 데일리 <b>' + localSum.dailyDays + '일</b></div>';
    }
    if (cloudCard) {
      cloudCard.innerHTML =
        '<div class="aldol-cf-head"><strong>클라우드 저장</strong>' +
        (cloudNewer ? '<span class="aldol-cf-latest">최신 저장</span>' : '') + '</div>' +
        '<div class="aldol-cf-meta">기기: ' + escapeHtml(cloudSum.deviceLabel) + '</div>' +
        '<div class="aldol-cf-meta">시각: ' + escapeHtml(formatKST(cloudSum.updatedAt)) + '</div>' +
        '<div class="aldol-cf-stats">점수 <b>' + cloudSum.score + '</b> · 클리어 <b>' + cloudSum.cleared + '장</b> · 도감 <b>' + cloudSum.discovered + '</b> · 데일리 <b>' + cloudSum.dailyDays + '일</b></div>';
    }

    const overlay = el("aldolConflictOverlay");
    if (overlay) overlay.hidden = false;
  }

  async function resolveConflict(choice) {
    const cf = P.pendingConflict;
    const overlay = el("aldolConflictOverlay");
    if (overlay) overlay.hidden = true;
    if (!cf) return;
    P.pendingConflict = null;

    if (choice === "cloud") {
      // 선택 안 한 로컬 기록을 사본으로 보존
      saveConflictBackup("local", cf.localEnv);
      applyCloudEnvelope(cf.cloudEnv);
      if (window.Aldol && typeof cf.cloudRevision === "number") {
        window.Aldol.setRevision(0, cf.cloudRevision);
      }
      P.syncState = "synced";
      P.lastSyncAt = new Date().toISOString();
      P.dirty = false;
      renderAccountUI();
      toast("클라우드 기록을 적용했어요. 기존 로컬 기록은 백업 사본으로 남겼어요.");
    } else {
      // 선택 안 한 클라우드 기록을 사본으로 보존
      saveConflictBackup("cloud", cf.cloudEnv);
      if (window.Aldol && typeof cf.cloudRevision === "number") {
        window.Aldol.setRevision(0, cf.cloudRevision);
      }
      await pushSaveToCloud(true);
      toast("이 기기 기록을 유지하고 클라우드에 올렸어요. 기존 클라우드 기록은 백업 사본으로 남겼어요.");
    }
  }

  function applyCloudEnvelope(env) {
    const bridge = getBridge();
    if (!bridge || !env) return;
    P.applyingCloud = true;
    try {
      bridge.applyCloudData(env.save || null, env.daily || null);
    } finally {
      P.applyingCloud = false;
    }
  }

  /* ================= 클라우드 세이브 동기화 ================= */
  async function syncOnStartup() {
    if (!P.sdkReady || !P.online || !window.Aldol) return;
    const localEnv = buildLocalEnvelope();
    const localHas = envelopeHasProgress(localEnv);

    P.syncState = "syncing";
    renderAccountUI();

    try {
      const cloudSave = await window.Aldol.load(0, { allowMissing: true });
      const cloudEnv = cloudSave && cloudSave.data ? cloudSave.data : null;
      const cloudHas = envelopeHasProgress(cloudEnv);
      const cloudRev = cloudSave ? cloudSave.revision : 0;

      if (!cloudHas && localHas) {
        // 기존 로컬 세이브 마이그레이션 -> 클라우드로 업로드
        await window.Aldol.save(0, localEnv, { expectedRevision: cloudRev });
        P.syncState = "synced";
        P.lastSyncAt = new Date().toISOString();
        P.dirty = false;
        P.startupSynced = true;
        renderAccountUI();
        toast("기존 로컬 기록을 클라우드에 자동 백업했어요.");
        return;
      }

      if (cloudHas && !localHas) {
        // 다른 기기/브라우저에서 이어하기
        applyCloudEnvelope(cloudEnv);
        P.syncState = "synced";
        P.lastSyncAt = new Date().toISOString();
        P.dirty = false;
        P.startupSynced = true;
        renderAccountUI();
        toast("클라우드 저장을 불러와 이어서 준비했어요.");
        return;
      }

      if (cloudHas && localHas) {
        const localFp = envelopeFingerprint(localEnv);
        const cloudFp = envelopeFingerprint(cloudEnv);
        if (localFp === cloudFp) {
          P.syncState = "synced";
          P.lastSyncAt = (cloudSave && cloudSave.updated_at) || new Date().toISOString();
          P.dirty = false;
          P.startupSynced = true;
          renderAccountUI();
          return;
        }
        // 양쪽 모두 다른 진행 존재 -> 충돌 해결 모달
        P.startupSynced = true;
        showConflictModal(localEnv, cloudEnv, cloudRev);
        return;
      }

      // 양쪽 모두 비어 있음
      P.syncState = "synced";
      P.lastSyncAt = new Date().toISOString();
      P.startupSynced = true;
      renderAccountUI();
    } catch (err) {
      P.syncState = "error";
      renderAccountUI();
      scheduleRetrySync();
    }
  }

  async function pushSaveToCloud(force) {
    if (!P.sdkReady || !P.online || !window.Aldol) {
      P.dirty = true;
      return false;
    }
    if (P.pendingConflict && !force) return false;
    const localEnv = buildLocalEnvelope();
    if (!localEnv) return false;

    P.syncState = "syncing";
    renderAccountUI();

    try {
      await window.Aldol.save(0, localEnv);
      P.syncState = "synced";
      P.lastSyncAt = new Date().toISOString();
      P.dirty = false;
      P.retryCount = 0;
      renderAccountUI();
      return true;
    } catch (err) {
      if (err && err.status === 409 && err.code === "SAVE_CONFLICT") {
        // 서버 revision이 앞서 있음 -> 최신 클라우드 로드 후 비교
        try {
          const latest = await window.Aldol.load(0, { allowMissing: true });
          const cloudEnv = latest && latest.data ? latest.data : null;
          const cloudRev = latest ? latest.revision : 0;
          if (!envelopeHasProgress(cloudEnv) || envelopeFingerprint(localEnv) === envelopeFingerprint(cloudEnv)) {
            await window.Aldol.save(0, localEnv, { expectedRevision: cloudRev });
            P.syncState = "synced";
            P.lastSyncAt = new Date().toISOString();
            P.dirty = false;
            renderAccountUI();
            return true;
          }
          showConflictModal(localEnv, cloudEnv, cloudRev);
          return false;
        } catch (e2) {
          P.syncState = "error";
          P.dirty = true;
          renderAccountUI();
          scheduleRetrySync();
          return false;
        }
      }
      P.syncState = "error";
      P.dirty = true;
      renderAccountUI();
      scheduleRetrySync();
      return false;
    }
  }

  function scheduleCloudSync() {
    if (P.applyingCloud) return;
    P.dirty = true;
    if (!P.sdkReady || !P.online) return;
    if (P.syncTimer) clearTimeout(P.syncTimer);
    P.syncTimer = setTimeout(() => {
      P.syncTimer = null;
      pushSaveToCloud(false);
    }, SYNC_DEBOUNCE_MS);
  }

  function scheduleRetrySync() {
    if (P.retryTimer) return;
    const delays = [10000, 25000, 60000];
    const wait = delays[Math.min(P.retryCount, delays.length - 1)];
    P.retryCount += 1;
    P.retryTimer = setTimeout(async () => {
      P.retryTimer = null;
      if (!P.online) {
        await tryReconnect();
        return;
      }
      if (!P.startupSynced) {
        await syncOnStartup();
      } else if (P.dirty) {
        await pushSaveToCloud(false);
      }
    }, wait);
  }

  /* ================= 세션 & 점수 제출 (멱등 재시도) ================= */
  async function ensureSession() {
    if (!P.sdkReady || !P.online || !window.Aldol) return null;
    if (P.activeSession) return P.activeSession;
    if (P.sessionPromise) return P.sessionPromise;
    P.sessionPromise = (async () => {
      try {
        const res = await window.Aldol.startSession();
        P.activeSession = {
          session_id: res.session_id,
          nonce: res.nonce,
          started_at: res.started_at,
          clientStartedMs: Date.now()
        };
        return P.activeSession;
      } catch (e) {
        return null;
      } finally {
        P.sessionPromise = null;
      }
    })();
    return P.sessionPromise;
  }

  function computeDailyScore(info) {
    const streakBonus = Math.min(500, Math.max(0, (info.streak || 0) * 50));
    const hintPenalty = Math.max(0, (info.hintStep || 0) * 150);
    let score = 500;
    if (info.mode === "combo") {
      const over = Math.max(0, (info.attempts || 1) - (info.par || 1));
      score = 1000 + (info.perfect ? 500 : 0) - over * 80 - hintPenalty + streakBonus;
    } else if (info.mode === "time") {
      score = Math.max(1, info.count || 0) * 250 + streakBonus;
    } else if (info.mode === "riddle") {
      const over = Math.max(0, (info.attempts || 1) - 1);
      score = 1000 + (info.firstTry ? 400 : 0) - over * 120 - hintPenalty + streakBonus;
    } else if (info.mode === "stage") {
      const over = Math.max(0, (info.attempts || 1) - 1);
      score = 1000 - over * 100 - hintPenalty + streakBonus;
    }
    return Math.min(MAX_SCORE, Math.max(200, Math.round(score)));
  }

  async function submitScoreEvent(evt) {
    const score = Math.min(MAX_SCORE, Math.max(1, Math.round(evt.score || 0)));
    const idempotencyKey = evt.idempotencyKey || ("wa-" + evt.kind + "-" + randomId());
    let session = P.activeSession;
    if (!session && P.sdkReady && P.online) {
      session = await ensureSession();
    }

    const playSeconds = session
      ? Math.max(0, Math.round(((Date.now() - session.clientStartedMs) / 1000) * 10) / 10)
      : 10;

    const record = {
      idempotency_key: idempotencyKey,
      session_id: session ? session.session_id : null,
      nonce: session ? session.nonce : null,
      score: score,
      play_seconds: playSeconds,
      detail: evt.detail || {},
      label: evt.label || "점수",
      status: "submitting",
      createdAt: new Date().toISOString(),
      attempts: 0
    };

    // 소비 예정 세션 분리
    if (session && P.activeSession && P.activeSession.session_id === session.session_id) {
      P.activeSession = null;
    }

    upsertPendingScore(record);
    P.lastScoreStatus = { state: "submitting", text: "랭킹 점수 등록 중..." };
    renderScoreStatusUI();

    await attemptScoreRecord(record);
    // 다음 플레이를 위해 새 세션 미리 준비
    if (P.online) ensureSession();
  }

  async function attemptScoreRecord(record) {
    if (!P.sdkReady || !P.online || !window.Aldol) {
      record.status = "uncertain";
      upsertPendingScore(record);
      P.lastScoreStatus = { state: "uncertain", text: "등록 확인 중 · 재접속 시 중복 없이 1회만 반영돼요" };
      renderScoreStatusUI();
      scheduleScoreRetry();
      return false;
    }

    // 오프라인 상태에서 생성되어 session_id가 아직 없던 레코드면 지금 세션 발급
    if (!record.session_id || !record.nonce) {
      const fresh = await ensureSession();
      if (!fresh) {
        record.status = "uncertain";
        upsertPendingScore(record);
        P.lastScoreStatus = { state: "uncertain", text: "등록 확인 중 · 재접속 시 중복 없이 1회만 반영돼요" };
        renderScoreStatusUI();
        scheduleScoreRetry();
        return false;
      }
      record.session_id = fresh.session_id;
      record.nonce = fresh.nonce;
      if (P.activeSession && P.activeSession.session_id === fresh.session_id) {
        P.activeSession = null;
      }
      upsertPendingScore(record);
    }

    record.attempts = (record.attempts || 0) + 1;
    try {
      const res = await window.Aldol.submitScore(record.score, record.detail, {
        session: {
          session_id: record.session_id,
          nonce: record.nonce,
          clientStartedMs: Date.now() - Math.round((record.play_seconds || 10) * 1000)
        },
        playSeconds: record.play_seconds,
        idempotencyKey: record.idempotency_key
      });
      if (res && res.accepted) {
        removePendingScore(record.idempotency_key);
        P.lastScoreStatus = {
          state: "ok",
          text: "랭킹 등록 완료 (" + Number(record.score).toLocaleString("ko-KR") + "점)"
        };
        renderScoreStatusUI();
        loadLeaderboard(P.leaderboardPeriod);
        return true;
      }
      record.status = "uncertain";
      upsertPendingScore(record);
      P.lastScoreStatus = { state: "uncertain", text: "등록 확인 중 · 잠시 후 자동 확인해요" };
      renderScoreStatusUI();
      scheduleScoreRetry();
      return false;
    } catch (err) {
      // 409 NONCE_ALREADY_USED / 400 INVALID_* 는 재시도해도 복구 불가하므로 정리
      if (err && (err.status === 400 || err.status === 404 || err.status === 409)) {
        removePendingScore(record.idempotency_key);
        P.lastScoreStatus = { state: "uncertain", text: "랭킹 등록이 생략되었어요 (" + (err.code || err.status) + ")" };
        renderScoreStatusUI();
        return false;
      }
      // 네트워크 오류 / 타임아웃 / 5xx / 429 -> 상태 불확실: '등록 확인 중' 유지 후 동일 idempotency_key로 재시도
      record.status = "uncertain";
      upsertPendingScore(record);
      P.lastScoreStatus = { state: "uncertain", text: "등록 확인 중 · 재접속 시 중복 없이 1회만 반영돼요" };
      renderScoreStatusUI();
      scheduleScoreRetry();
      return false;
    }
  }

  function scheduleScoreRetry() {
    if (P.scoreRetryTimer) return;
    P.scoreRetryTimer = setTimeout(() => {
      P.scoreRetryTimer = null;
      flushPendingScores();
    }, 15000);
  }

  async function flushPendingScores() {
    const list = readPendingScores();
    if (!list.length) return;
    if (!P.sdkReady || !P.online) {
      renderScoreStatusUI();
      return;
    }
    for (const item of list) {
      await attemptScoreRecord(item);
    }
  }

  /* ================= 랭킹 조회 ================= */
  async function loadLeaderboard(period) {
    const targetPeriod = period || P.leaderboardPeriod || "daily";
    P.leaderboardPeriod = targetPeriod;
    renderLeaderboardUI();

    if (!P.sdkReady || !window.Aldol) return;
    try {
      const data = await window.Aldol.leaderboard(targetPeriod, 30);
      P.leaderboardData = data;
      renderLeaderboardUI();
    } catch (e) {
      // 오프라인/실패 시 기존 캐시 유지 또는 안내 표시
      renderLeaderboardUI();
    }
  }

  /* ================= Google 계정 연결 승계 ================= */
  async function linkGoogleAccount() {
    if (!P.auth || !P.auth.currentUser || !window.firebase) {
      toast("지금은 오프라인 상태라 Google 연결을 할 수 없어요.");
      return;
    }
    const btn = el("aldolGoogleLinkBtn");
    const msgEl = el("aldolAuthMsg");
    if (btn) btn.disabled = true;
    if (msgEl) { msgEl.hidden = true; msgEl.textContent = ""; }

    try {
      const provider = new window.firebase.auth.GoogleAuthProvider();
      provider.setCustomParameters({ prompt: "select_account" });
      const cred = await P.auth.currentUser.linkWithPopup(provider);
      P.firebaseUser = cred.user;
      // 새 비익명 ID 토큰 강제 갱신 후 플랫폼 계정 승계 API 호출
      await cred.user.getIdToken(true);
      const linkedUser = await window.Aldol.linkAccount({
        display_name: cred.user.displayName || undefined,
        avatar_url: cred.user.photoURL || undefined
      });
      P.platformUser = linkedUser;
      const switchBtn = el("aldolGoogleSwitchBtn");
      if (switchBtn) { delete switchBtn.dataset.show; switchBtn.hidden = true; }
      renderAccountUI();
      toast("Google 계정 연결 완료! 기존 세이브와 기록이 그대로 유지돼요.");
      loadLeaderboard(P.leaderboardPeriod);
    } catch (err) {
      const code = err && err.code ? String(err.code) : "";
      let text = "Google 연결에 실패했어요. 잠시 후 다시 시도해 주세요.";
      if (code === "auth/popup-closed-by-user" || code === "auth/cancelled-popup-request") {
        text = "Google 로그인 창이 닫혔어요. 기존 게스트 기록은 그대로 안전해요.";
      } else if (code === "auth/popup-blocked") {
        text = "브라우저에서 팝업이 차단됐어요. 팝업 허용 후 다시 눌러주세요.";
      } else if (code === "auth/unauthorized-domain") {
        text = "현재 프리뷰 도메인이 Firebase 승인 도메인에 아직 등록되지 않아 팝업 연결이 제한됐어요.";
      } else if (code === "auth/credential-already-in-use" || code === "PROVIDER_ACCOUNT_CONFLICT") {
        text = "이 Google 계정은 이미 다른 알돌 계정에 연결돼 있어요. 아래 버튼으로 해당 계정으로 전환 로그인할 수 있어요.";
        const switchBtn = el("aldolGoogleSwitchBtn");
        if (switchBtn) { switchBtn.dataset.show = "1"; switchBtn.hidden = false; }
      }
      if (msgEl) { msgEl.textContent = text; msgEl.hidden = false; }
      toast(text);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function switchToExistingGoogleAccount() {
    if (!P.auth || !window.firebase) return;
    const btn = el("aldolGoogleSwitchBtn");
    if (btn) btn.disabled = true;
    try {
      const provider = new window.firebase.auth.GoogleAuthProvider();
      provider.setCustomParameters({ prompt: "select_account" });
      const cred = await P.auth.signInWithPopup(provider);
      P.firebaseUser = cred.user;
      await cred.user.getIdToken(true);
      window.Aldol.resetLocalState();
      P.activeSession = null;
      P.platformUser = await window.Aldol.me();
      P.startupSynced = false;
      if (btn) { delete btn.dataset.show; btn.hidden = true; }
      renderAccountUI();
      await syncOnStartup();
      await ensureSession();
      loadLeaderboard(P.leaderboardPeriod);
      toast("Google 계정으로 전환했어요.");
    } catch (err) {
      toast("계정 전환이 취소되었거나 실패했어요.");
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function updateDisplayName() {
    const input = el("aldolNickInput");
    if (!input || !P.online || !window.Aldol) return;
    const name = input.value.trim().slice(0, 24);
    if (!name) { toast("표시할 이름을 입력해 주세요."); return; }
    try {
      P.platformUser = await window.Aldol.updateProfile({ display_name: name });
      input.value = "";
      renderAccountUI();
      loadLeaderboard(P.leaderboardPeriod);
      toast("프로필 이름이 변경되었어요.");
    } catch (e) {
      toast("이름 변경에 실패했어요. 잠시 후 다시 시도해 주세요.");
    }
  }

  /* ================= 충돌 백업 사본 뷰어 ================= */
  function openBackupModal() {
    const overlay = el("aldolBackupOverlay");
    const listEl = el("aldolBackupList");
    if (!overlay || !listEl) return;
    const backups = readLocalBackups();
    if (!backups.length) {
      listEl.innerHTML = '<div class="aldol-lb-empty">보관된 충돌 백업 사본이 없어요.</div>';
    } else {
      listEl.innerHTML = backups.map((b) => {
        const s = b.summary || {};
        const srcTag = b.source === "cloud" ? "클라우드 사본" : "로컬 사본";
        return (
          '<div class="aldol-backup-item">' +
            '<div class="aldol-cf-head"><strong>' + srcTag + '</strong><span>' + escapeHtml(formatKST(b.backedUpAt)) + '</span></div>' +
            '<div class="aldol-cf-meta">기기: ' + escapeHtml(s.deviceLabel || "-") + ' · 저장 시각: ' + escapeHtml(formatKST(s.updatedAt)) + '</div>' +
            '<div class="aldol-cf-stats">점수 <b>' + (s.score || 0) + '</b> · 클리어 <b>' + (s.cleared || 0) + '장</b> · 도감 <b>' + (s.discovered || 0) + '</b> · 데일리 <b>' + (s.dailyDays || 0) + '일</b></div>' +
            '<button type="button" class="sub-btn" data-restore-backup="' + escapeHtml(b.id) + '">이 사본으로 복원</button>' +
          '</div>'
        );
      }).join("");
    }
    overlay.hidden = false;
  }

  async function restoreBackupById(id) {
    const backups = readLocalBackups();
    const target = backups.find((b) => b.id === id);
    if (!target || !target.envelope) return;
    const current = buildLocalEnvelope();
    if (current && envelopeHasProgress(current)) {
      saveConflictBackup("local", current);
    }
    applyCloudEnvelope(target.envelope);
    const overlay = el("aldolBackupOverlay");
    if (overlay) overlay.hidden = true;
    toast("백업 사본을 복원했어요.");
    if (P.online) await pushSaveToCloud(true);
  }

  /* ================= 초기화 & 재연결 ================= */
  async function connectPlatform() {
    try {
      // 1. Firebase Compat SDK + ALDOL SDK 동적 로드 (실패 시 오프라인 폴백)
      await loadScript("https://www.gstatic.com/firebasejs/" + FIREBASE_VERSION + "/firebase-app-compat.js", 9000);
      await loadScript("https://www.gstatic.com/firebasejs/" + FIREBASE_VERSION + "/firebase-auth-compat.js", 9000);
      await loadScript(API_BASE + "/sdk/aldol.js", 9000);

      if (!window.firebase || !window.Aldol) {
        throw new Error("SDK unavailable");
      }

      if (!window.firebase.apps || !window.firebase.apps.length) {
        window.firebase.initializeApp(FIREBASE_CONFIG);
      }
      P.auth = window.firebase.auth();

      // 2. 기존 로그인 확인 또는 익명 게스트 자동 로그인
      const user = await new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) { settled = true; reject(new Error("Auth init timeout")); }
        }, 9000);
        const unsub = P.auth.onAuthStateChanged(async (u) => {
          if (settled) return;
          unsub();
          try {
            if (u) {
              settled = true;
              clearTimeout(timer);
              resolve(u);
            } else {
              const cred = await P.auth.signInAnonymously();
              settled = true;
              clearTimeout(timer);
              resolve(cred.user);
            }
          } catch (e) {
            settled = true;
            clearTimeout(timer);
            reject(e);
          }
        });
      });

      P.firebaseUser = user;

      // 3. ALDOL SDK 초기화 (fetchWithTimeout 주입)
      window.Aldol.init({
        game: GAME_SLUG,
        baseUrl: API_BASE,
        fetch: fetchWithTimeout,
        getToken: async () => {
          const cur = P.auth && P.auth.currentUser;
          return cur ? await cur.getIdToken() : null;
        }
      });
      P.sdkReady = true;

      // 4. 플랫폼 프로필 생성/조회
      P.platformUser = await window.Aldol.me();
      P.online = true;
      P.offlineReason = "";
      renderAccountUI();

      // 5. 초기 동기화 + 보류 점수 재전송 + 세션 시작 + 랭킹 로드
      await syncOnStartup();
      await flushPendingScores();
      await ensureSession();
      loadLeaderboard(P.leaderboardPeriod);
    } catch (err) {
      P.online = false;
      P.syncState = "offline";
      P.offlineReason = "지금은 오프라인이거나 플랫폼 서버에 연결할 수 없어요. 로컬 저장으로 정상 플레이할 수 있어요.";
      renderAccountUI();
      renderLeaderboardUI();
      renderScoreStatusUI();
      scheduleRetrySync();
    }
  }

  async function tryReconnect() {
    if (P.online) return;
    await connectPlatform();
  }

  /* ================= DOM 이벤트 바인딩 ================= */
  function bindUI() {
    const linkBtn = el("aldolGoogleLinkBtn");
    if (linkBtn) linkBtn.addEventListener("click", () => linkGoogleAccount());

    const switchBtn = el("aldolGoogleSwitchBtn");
    if (switchBtn) switchBtn.addEventListener("click", () => switchToExistingGoogleAccount());

    const syncBtn = el("aldolManualSyncBtn");
    if (syncBtn) syncBtn.addEventListener("click", async () => {
      if (!P.online) { await tryReconnect(); return; }
      if (!P.startupSynced) await syncOnStartup();
      else await pushSaveToCloud(false);
    });

    const nickBtn = el("aldolNickSaveBtn");
    if (nickBtn) nickBtn.addEventListener("click", () => updateDisplayName());

    const backupBtn = el("aldolBackupListBtn");
    if (backupBtn) backupBtn.addEventListener("click", () => openBackupModal());

    const backupClose = el("aldolBackupCloseBtn");
    if (backupClose) backupClose.addEventListener("click", () => {
      const ov = el("aldolBackupOverlay");
      if (ov) ov.hidden = true;
    });

    const backupList = el("aldolBackupList");
    if (backupList) backupList.addEventListener("click", (ev) => {
      const btn = ev.target.closest("[data-restore-backup]");
      if (!btn) return;
      restoreBackupById(btn.dataset.restoreBackup);
    });

    const useLocalBtn = el("aldolConflictUseLocal");
    if (useLocalBtn) useLocalBtn.addEventListener("click", () => resolveConflict("local"));

    const useCloudBtn = el("aldolConflictUseCloud");
    if (useCloudBtn) useCloudBtn.addEventListener("click", () => resolveConflict("cloud"));

    document.querySelectorAll("[data-lb-period]").forEach((btn) => {
      btn.addEventListener("click", () => loadLeaderboard(btn.dataset.lbPeriod));
    });

    const lbRefresh = el("aldolLbRefreshBtn");
    if (lbRefresh) lbRefresh.addEventListener("click", () => {
      flushPendingScores();
      loadLeaderboard(P.leaderboardPeriod);
    });

    const dailyLbJump = el("dailyOpenRankingBtn");
    if (dailyLbJump) dailyLbJump.addEventListener("click", () => {
      const navBtn = document.querySelector('.home-bottomnav-item[data-nav-tab="record"]');
      if (navBtn) navBtn.click();
      const card = el("aldolLeaderboardCard");
      if (card) setTimeout(() => card.scrollIntoView({ behavior: "smooth", block: "start" }), 60);
    });

    window.addEventListener("online", () => {
      if (!P.online) tryReconnect();
      else {
        if (P.dirty) pushSaveToCloud(false);
        flushPendingScores();
      }
    });

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden" && P.dirty && P.online) {
        pushSaveToCloud(false);
      }
    });
  }

  /* ================= 게임 훅 공개 API ================= */
  function getUserScopeId() {
    if (P.platformUser && P.platformUser.id) return String(P.platformUser.id);
    if (P.firebaseUser && P.firebaseUser.uid) return String(P.firebaseUser.uid);
    return String(getDeviceInfo().id || "anon");
  }

  window.WordAlchemyPlatform = {
    getState: () => P,
    onLocalSave: () => {
      scheduleCloudSync();
    },
    onDailyCleared: (info) => {
      const score = computeDailyScore(info);
      const scope = getUserScopeId().slice(0, 36);
      const key = "wa-" + scope + "-daily-" + info.dateStr + "-" + info.mode + "-" + score;
      submitScoreEvent({
        kind: "daily",
        score: score,
        idempotencyKey: key,
        label: "데일리 " + info.mode,
        detail: {
          kind: "daily",
          mode: info.mode,
          date: info.dateStr,
          attempts: info.attempts,
          par: info.par,
          perfect: !!info.perfect,
          count: info.count,
          streak: info.streak || 0
        }
      });
    },
    onStageCleared: (info) => {
      const score = Math.min(MAX_SCORE, Math.max(100, Math.round(info.score || 100)));
      const scope = getUserScopeId().slice(0, 36);
      const key = "wa-" + scope + "-stage-" + info.stageIdx + "-" + score + "-" + (info.stars || 0);
      submitScoreEvent({
        kind: "stage",
        score: score,
        idempotencyKey: key,
        label: info.title || ("스테이지 " + (info.stageIdx + 1)),
        detail: {
          kind: "stage",
          stageIdx: info.stageIdx,
          title: info.title,
          stars: info.stars,
          clearedCount: info.clearedCount
        }
      });
    },
    refreshLeaderboard: (period) => loadLeaderboard(period),
    manualSync: () => pushSaveToCloud(false),
    linkGoogle: () => linkGoogleAccount(),
    // 테스트/진단용 충돌 시뮬레이션 없이도 상태 확인 가능
    getPendingScores: () => readPendingScores(),
    getBackups: () => readLocalBackups()
  };

  function init() {
    getDeviceInfo();
    bindUI();
    renderAccountUI();
    renderLeaderboardUI();
    renderScoreStatusUI();
    connectPlatform();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
