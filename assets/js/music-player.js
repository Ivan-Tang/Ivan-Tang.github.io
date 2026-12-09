/*!
 * 全站悬浮音乐播放器
 * - embed 模式：面板打开时懒加载第三方 iframe，JS 只负责面板开合
 * - audio 模式：播放 / 暂停、上一首 / 下一首、拖动进度、音量、跨页面续播
 * 无播放器时不做任何事。
 */
(function () {
  'use strict';

  var root = document.getElementById('music-player');
  if (!root) return;

  var STATE_KEY = 'music-player:state';
  var VOLUME_KEY = 'music-player:volume';

  /* ---------- 安全的 sessionStorage（隐私模式下可能抛异常） ---------- */

  function readState() {
    try {
      var raw = window.sessionStorage.getItem(STATE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }

  function writeState(state) {
    try {
      window.sessionStorage.setItem(STATE_KEY, JSON.stringify(state));
    } catch (e) {
      /* 忽略 */
    }
  }

  function readVolume() {
    try {
      var v = window.localStorage.getItem(VOLUME_KEY);
      return v === null ? null : parseFloat(v);
    } catch (e) {
      return null;
    }
  }

  function writeVolume(v) {
    try {
      window.localStorage.setItem(VOLUME_KEY, String(v));
    } catch (e) {
      /* 忽略 */
    }
  }

  /* ---------- 面板开合（两种模式共用） ---------- */

  var toggleBtn = document.getElementById('music-player-toggle');
  var panel = document.getElementById('music-player-panel');
  var frame = document.getElementById('music-player-frame');
  var frameLoaded = false;

  function openPanel() {
    root.classList.add('music-player--open');
    toggleBtn.setAttribute('aria-expanded', 'true');
    toggleBtn.setAttribute('aria-label', '收起音乐播放器');
    panel.setAttribute('aria-hidden', 'false');
    if (frame && !frameLoaded) {
      frame.src = frame.getAttribute('data-src');
      frameLoaded = true;
    }
  }

  function closePanel() {
    root.classList.remove('music-player--open');
    toggleBtn.setAttribute('aria-expanded', 'false');
    toggleBtn.setAttribute('aria-label', '打开音乐播放器');
    panel.setAttribute('aria-hidden', 'true');
  }

  toggleBtn.addEventListener('click', function () {
    if (root.classList.contains('music-player--open')) {
      closePanel();
    } else {
      openPanel();
    }
    if (mode === 'audio' && audio.paused && hasLoaded && !blocked) {
      play();
    }
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && root.classList.contains('music-player--open')) {
      closePanel();
      toggleBtn.focus();
    }
  });

  var mode = root.getAttribute('data-mode');
  if (mode === 'embed') return; // embed 模式到此为止

  /* ---------- audio 模式 ---------- */

  var audio = document.getElementById('music-player-audio');
  var tracksEl = document.getElementById('music-player-tracks');
  var tracks = [];
  try {
    tracks = JSON.parse(tracksEl.textContent) || [];
  } catch (e) {
    return;
  }
  if (!tracks.length) return;

  var titleEl = root.querySelector('.music-player__title');
  var artistEl = root.querySelector('.music-player__artist');
  var bar = document.getElementById('music-player-bar');
  var fill = document.getElementById('music-player-fill');
  var elapsedEl = root.querySelector('.music-player__elapsed');
  var durationEl = root.querySelector('.music-player__duration');
  var playBtn = root.querySelector('[data-action="toggle"]');
  var prevBtn = root.querySelector('[data-action="prev"]');
  var nextBtn = root.querySelector('[data-action="next"]');
  var muteBtn = root.querySelector('[data-action="mute"]');
  var volumeEl = document.getElementById('music-player-volume');
  var hint = document.getElementById('music-player-hint');

  var index = 0;
  var hasLoaded = false;
  var blocked = false;
  var seeking = false;
  var pendingTime = 0;
  var loop = root.getAttribute('data-loop') !== 'false';
  var shuffle = root.getAttribute('data-shuffle') === 'true';
  var lastVolume = 0.6;

  function fmt(seconds) {
    if (!isFinite(seconds) || seconds < 0) return '0:00';
    var m = Math.floor(seconds / 60);
    var s = Math.floor(seconds % 60);
    return m + ':' + (s < 10 ? '0' : '') + s;
  }

  function updateMediaSession() {
    if (!('mediaSession' in navigator)) return;
    var track = tracks[index];
    try {
      navigator.mediaSession.metadata = new window.MediaMetadata({
        title: track.title,
        artist: track.artist || '',
        album: 'Personal site'
      });
      navigator.mediaSession.setActionHandler('play', play);
      navigator.mediaSession.setActionHandler('pause', pause);
      navigator.mediaSession.setActionHandler('previoustrack', prev);
      navigator.mediaSession.setActionHandler('nexttrack', next);
    } catch (e) {
      /* 部分浏览器不支持部分 handler */
    }
  }

  function load(i, time) {
    if (shuffle && tracks.length > 1) {
      var candidate = i;
      while (candidate === index) {
        candidate = Math.floor(Math.random() * tracks.length);
      }
      i = candidate;
    }
    index = ((i % tracks.length) + tracks.length) % tracks.length;
    var track = tracks[index];
    pendingTime = time || 0;
    audio.src = track.src;
    audio.load();
    titleEl.textContent = track.title;
    artistEl.textContent = track.artist || '';
    titleEl.setAttribute('title', track.title);
    hasLoaded = true;
    fill.style.width = '0%';
    elapsedEl.textContent = '0:00';
    durationEl.textContent = '0:00';
    updateMediaSession();
  }

  function play() {
    blocked = false;
    hint.hidden = true;
    root.classList.remove('music-player--blocked');
    var p = audio.play();
    if (p && typeof p.catch === 'function') {
      p.catch(function () {
        // 浏览器自动播放策略拦截
        blocked = true;
        root.classList.add('music-player--blocked');
        hint.hidden = false;
        syncPlayIcon();
      });
    }
  }

  function pause() {
    audio.pause();
  }

  function prev() {
    if (audio.currentTime > 3) {
      audio.currentTime = 0;
      play();
      return;
    }
    load(index - 1, 0);
    play();
  }

  function next() {
    load(index + 1, 0);
    play();
  }

  function syncPlayIcon() {
    var playing = !audio.paused && !audio.ended;
    var icon = playBtn.querySelector('i');
    icon.className = playing ? 'fa-solid fa-pause' : 'fa-solid fa-play';
    playBtn.setAttribute('aria-label', playing ? '暂停' : '播放');
    playBtn.setAttribute('title', playing ? '暂停' : '播放');
    root.classList.toggle('music-player--playing', playing);
  }

  /* 进度条 */

  function ratioFromEvent(e) {
    var rect = bar.getBoundingClientRect();
    var ratio = (e.clientX - rect.left) / rect.width;
    return Math.min(1, Math.max(0, ratio));
  }

  function previewRatio(ratio) {
    fill.style.width = (ratio * 100) + '%';
    if (isFinite(audio.duration)) {
      elapsedEl.textContent = fmt(ratio * audio.duration);
    }
    bar.setAttribute('aria-valuenow', Math.round(ratio * 100));
  }

  bar.addEventListener('pointerdown', function (e) {
    if (!isFinite(audio.duration) || audio.duration === 0) return;
    seeking = true;
    bar.setPointerCapture(e.pointerId);
    previewRatio(ratioFromEvent(e));
  });

  bar.addEventListener('pointermove', function (e) {
    if (!seeking) return;
    previewRatio(ratioFromEvent(e));
  });

  bar.addEventListener('pointerup', function (e) {
    if (!seeking) return;
    seeking = false;
    var ratio = ratioFromEvent(e);
    if (isFinite(audio.duration)) {
      audio.currentTime = ratio * audio.duration;
    }
  });

  bar.addEventListener('pointercancel', function () {
    seeking = false;
  });

  bar.addEventListener('keydown', function (e) {
    if (!isFinite(audio.duration)) return;
    var step = 5;
    var delta = 0;
    if (e.key === 'ArrowRight') delta = step;
    else if (e.key === 'ArrowLeft') delta = -step;
    else return;
    e.preventDefault();
    audio.currentTime = Math.min(audio.duration, Math.max(0, audio.currentTime + delta));
  });

  /* 控件 */

  playBtn.addEventListener('click', function () {
    if (audio.paused) {
      if (!hasLoaded) load(index, pendingTime);
      play();
    } else {
      pause();
    }
  });

  prevBtn.addEventListener('click', prev);
  nextBtn.addEventListener('click', next);

  muteBtn.addEventListener('click', function () {
    if (audio.volume > 0) {
      lastVolume = audio.volume;
      audio.volume = 0;
    } else {
      audio.volume = lastVolume || 0.6;
    }
    volumeEl.value = audio.volume;
    syncMuteIcon();
    writeVolume(audio.volume);
  });

  volumeEl.addEventListener('input', function () {
    audio.volume = parseFloat(volumeEl.value);
    if (audio.volume > 0) lastVolume = audio.volume;
    syncMuteIcon();
    writeVolume(audio.volume);
  });

  function syncMuteIcon() {
    var icon = muteBtn.querySelector('i');
    if (audio.volume === 0) {
      icon.className = 'fa-solid fa-volume-xmark';
      muteBtn.setAttribute('aria-label', '取消静音');
    } else if (audio.volume < 0.5) {
      icon.className = 'fa-solid fa-volume-low';
      muteBtn.setAttribute('aria-label', '静音');
    } else {
      icon.className = 'fa-solid fa-volume-high';
      muteBtn.setAttribute('aria-label', '静音');
    }
  }

  /* 音频事件 */

  audio.addEventListener('loadedmetadata', function () {
    durationEl.textContent = fmt(audio.duration);
    if (pendingTime > 0 && pendingTime < audio.duration) {
      audio.currentTime = pendingTime;
      pendingTime = 0;
    }
  });

  audio.addEventListener('timeupdate', function () {
    if (seeking || !isFinite(audio.duration) || audio.duration === 0) return;
    var ratio = audio.currentTime / audio.duration;
    fill.style.width = (ratio * 100) + '%';
    bar.setAttribute('aria-valuenow', Math.round(ratio * 100));
    elapsedEl.textContent = fmt(audio.currentTime);
  });

  audio.addEventListener('play', syncPlayIcon);
  audio.addEventListener('pause', syncPlayIcon);
  audio.addEventListener('ended', function () {
    var isLast = index === tracks.length - 1;
    if (isLast && !loop) {
      syncPlayIcon();
      return;
    }
    next();
  });
  audio.addEventListener('error', function () {
    // 外链失效 / 防盗链 / 格式不支持
    root.classList.add('music-player--error');
    hint.hidden = false;
    hint.textContent = '这首无法加载（外链可能失效或被防盗链拦截）';
    syncPlayIcon();
  });

  /* 跨页面续播 */

  function saveState() {
    if (!hasLoaded) return;
    writeState({
      index: index,
      time: audio.currentTime || 0,
      playing: !audio.paused && !audio.ended,
      at: Date.now()
    });
  }

  window.addEventListener('pagehide', saveState);
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') saveState();
  });
  setInterval(saveState, 2000);

  /* 初始化 */

  var saved = readState();
  var savedVolume = readVolume();
  audio.volume = savedVolume === null ? parseFloat(root.getAttribute('data-volume')) || 0.6 : savedVolume;
  volumeEl.value = audio.volume;
  syncMuteIcon();

  if (saved && typeof saved.index === 'number' && saved.index >= 0 && saved.index < tracks.length) {
    index = saved.index;
    load(saved.index, saved.time || 0);
    if (saved.playing) {
      // 同一会话内用户此前点过播放，大概率允许续播；被拦截时会显示提示
      play();
    }
  } else {
    load(0, 0);
  }

  root.classList.add('music-player--ready');
})();
