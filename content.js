/* U-FRET Capo Move
 *
 * U-FRET の曲ページに、行単位で「ここからカポをこの位置にする」という指示を
 * 設定・表示する Chrome 拡張のコンテンツスクリプト。
 *
 * - 各 .chord-row に対し、編集モード中は [+ カポ移動] ボタンを表示
 * - 設定すると、その行の前にバナーを表示し、その行以降のコード表示を新カポ用に再トランスポーズ
 * - U-FRET 側がカポ変更などで楽譜を再描画しても、MutationObserver で再適用
 * - 楽曲ID単位で chrome.storage.local に保存
 */

(function () {
  'use strict';

  const STORAGE_PREFIX = 'ufcm:';

  // ---------- 音楽ユーティリティ ----------
  const PC_OF = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
  const SHARP_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const FLAT_NAMES  = ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'G♭', 'G', 'A♭', 'A', 'B♭', 'B'];

  function transposeChord(chord, semitones, songPrefersFlat) {
    if (!chord || semitones === 0) return chord;
    const trimmed = chord.trim();
    if (!trimmed || trimmed === 'N.C.' || trimmed === 'N.C') return chord;
    if (chord.includes('/')) {
      return chord.split('/').map(p => transposeChord(p, semitones, songPrefersFlat)).join('/');
    }
    const m = chord.match(/^\s*([A-G])([#♭]?)(.*)$/);
    if (!m) return chord;
    const letter = m[1];
    const accidental = m[2];
    const suffix = m[3];
    let pc = PC_OF[letter];
    if (accidental === '#') pc = (pc + 1) % 12;
    else if (accidental === '♭') pc = (pc + 11) % 12;
    const newPC = ((pc + semitones) % 12 + 12) % 12;
    let preferFlat;
    if (accidental === '♭') preferFlat = true;
    else if (accidental === '#') preferFlat = false;
    else preferFlat = songPrefersFlat;
    const root = preferFlat ? FLAT_NAMES[newPC] : SHARP_NAMES[newPC];
    return root + suffix;
  }

  function chordToImage(chord, chordBase) {
    const name0 = String(chord).trim().toLowerCase();
    if (!name0) return '';
    let dir = name0.substring(0, 1);
    if (name0.length > 1) {
      const t = name0.substring(1, 2);
      if (t === '#') dir += '1';
      else if (t === '♭') dir += '2';
    }
    let name = name0.replace(/#/g, '1').replace(/♭/g, '2').replace(/\//g, '_').replace(/\./g, '3');
    if ((chordBase === 'chord_data_bass' || chordBase === 'chord_data_power') && dir !== 'n') {
      name = dir;
    } else if (chordBase === 'chord_data_ukulele') {
      name = name.replace(/_(.)*/g, '');
      if (name.indexOf('+') !== -1) name = dir;
    }
    return '/' + chordBase + '/' + dir + '/' + name + '.html';
  }

  // ---------- 状態 ----------
  let songId = null;
  let markers = [];
  let observer = null;
  let applyTimer = null;
  let songPrefersFlat = null;

  // ---------- DOM ヘルパ ----------
  function getSongId() {
    return new URLSearchParams(location.search).get('data');
  }
  function getSheet() {
    return document.querySelector('#my-chord-data');
  }
  // U-FRET の key_scrollbar は表示上のカポ位置と符号が逆(Capo 3 → value=-3)。
  // ユーザー目線の正の数(Capo 3 → 3)に正規化して扱う。
  function getCurrentCapo() {
    const input = document.querySelector('input[name="key_scrollbar"]');
    if (!input) return 0;
    const raw = parseInt(input.value, 10);
    return isNaN(raw) ? 0 : -raw;
  }
  function getChordBase() {
    const sheet = getSheet();
    return (sheet && sheet.getAttribute('chord-base')) || 'chord_data';
  }
  function getRows() {
    const sheet = getSheet();
    if (!sheet) return [];
    return Array.from(sheet.querySelectorAll(':scope > .row.chord-row'));
  }
  function getRowLyric(row) {
    return Array.from(row.querySelectorAll('.mejiowvnz .col'))
      .map(c => c.textContent || '').join('').trim();
  }
  function escapeHTML(s) {
    return String(s).replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  function detectFlatPreference() {
    if (songPrefersFlat !== null) return songPrefersFlat;
    let flat = 0, sharp = 0;
    getRows().forEach(row => {
      row.querySelectorAll('.krijcheug rt').forEach(rt => {
        const t = rt.textContent || '';
        if (t.includes('♭')) flat++;
        if (t.includes('#')) sharp++;
      });
    });
    songPrefersFlat = flat >= sharp;
    return songPrefersFlat;
  }

  // ---------- ストレージ ----------
  function loadMarkers(id) {
    const key = STORAGE_PREFIX + id;
    return new Promise(resolve => {
      chrome.storage.local.get([key], data => {
        const stored = data && data[key];
        resolve(Array.isArray(stored && stored.markers) ? stored.markers : []);
      });
    });
  }
  function saveMarkers(id, list) {
    const key = STORAGE_PREFIX + id;
    return new Promise(resolve => {
      chrome.storage.local.set({ [key]: { markers: list } }, () => resolve());
    });
  }

  // ---------- マーカーの適用 ----------
  function sortedMarkers() {
    return markers.slice().sort((a, b) => a.rowIndex - b.rowIndex);
  }

  function applyMarkers() {
    const sheet = getSheet();
    if (!sheet) return;
    const rows = getRows();

    sheet.querySelectorAll(':scope > .ufcm-marker-banner').forEach(el => el.remove());
    rows.forEach(r => {
      r.classList.remove('ufcm-marked');
      r.classList.add('ufcm-row-anchor');
    });

    if (rows.length === 0) {
      ensureRowButtons();
      return;
    }

    const currentCapo = getCurrentCapo();
    const chordBase = getChordBase();
    const flatPref = detectFlatPreference();
    const sm = sortedMarkers().filter(m => m.rowIndex >= 0 && m.rowIndex < rows.length);

    let activeIdx = -1;
    rows.forEach((row, idx) => {
      while (activeIdx + 1 < sm.length && sm[activeIdx + 1].rowIndex <= idx) {
        activeIdx++;
      }
      const activeMarker = activeIdx >= 0 ? sm[activeIdx] : null;
      const activeCapo = activeMarker ? activeMarker.newCapo : currentCapo;
      const semitones = currentCapo - activeCapo;

      const markerForRow = sm.find(m => m.rowIndex === idx);
      if (markerForRow) {
        row.classList.add('ufcm-marked');
        const banner = createBanner(markerForRow, currentCapo);
        row.parentNode.insertBefore(banner, row);
      }

      if (semitones !== 0) {
        row.querySelectorAll('.chord .krijcheug ruby').forEach(ruby => {
          const rt = ruby.querySelector('rt');
          if (!rt) return;
          const original = rt.textContent || '';
          const transposed = transposeChord(original, semitones, flatPref);
          if (transposed !== original) {
            rt.textContent = transposed;
            const img = ruby.querySelector('img');
            if (img) img.setAttribute('src', chordToImage(transposed, chordBase));
          }
        });
      }
    });

    ensureRowButtons();
  }

  function createBanner(marker, currentCapo) {
    const banner = document.createElement('div');
    banner.className = 'ufcm-marker-banner';
    const delta = marker.newCapo - currentCapo;
    const deltaText = delta === 0 ? '同じ' : (delta > 0 ? `+${delta}フレット` : `${delta}フレット`);
    banner.innerHTML =
      '<span class="ufcm-marker-icon">🎸</span>' +
      `<span>カポ <b>${currentCapo}</b></span>` +
      '<span class="ufcm-marker-arrow">→</span>' +
      `<span>カポ <b>${marker.newCapo}</b></span>` +
      `<span class="ufcm-marker-delta">(${deltaText})</span>` +
      '<button class="ufcm-marker-edit" type="button">編集</button>';
    banner.querySelector('.ufcm-marker-edit').addEventListener('click', e => {
      e.preventDefault();
      e.stopPropagation();
      openModal(marker.rowIndex);
    });
    return banner;
  }

  function ensureRowButtons() {
    getRows().forEach((row, idx) => {
      let btn = row.querySelector(':scope > .ufcm-row-btn');
      if (!btn) {
        btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ufcm-row-btn';
        btn.textContent = '+ カポ移動';
        btn.addEventListener('click', e => {
          e.preventDefault();
          e.stopPropagation();
          openModal(parseInt(btn.dataset.rowIndex, 10));
        });
        row.appendChild(btn);
      }
      btn.dataset.rowIndex = String(idx);
      row.classList.add('ufcm-row-anchor');
    });
  }

  // ---------- モーダル ----------
  function closeModal() {
    const bd = document.querySelector('.ufcm-modal-backdrop');
    if (bd) {
      if (bd._onKeyDown) document.removeEventListener('keydown', bd._onKeyDown);
      bd.remove();
    }
  }

  function openModal(rowIndex) {
    const rows = getRows();
    const row = rows[rowIndex];
    if (!row) return;
    const lyric = getRowLyric(row);
    const existing = markers.find(m => m.rowIndex === rowIndex);
    const currentCapo = getCurrentCapo();
    const initialCapo = existing ? existing.newCapo : currentCapo;

    closeModal();

    const backdrop = document.createElement('div');
    backdrop.className = 'ufcm-modal-backdrop';
    backdrop.addEventListener('click', e => {
      if (e.target === backdrop) closeModal();
    });

    const modal = document.createElement('div');
    modal.className = 'ufcm-modal';
    const lyricSnippet = lyric ? `この行: 「${escapeHTML(lyric.slice(0, 60))}${lyric.length > 60 ? '…' : ''}」` : 'この行（歌詞なし）';
    modal.innerHTML =
      '<h3>🎸 カポ移動マーカー</h3>' +
      `<p class="ufcm-modal-sub">${lyricSnippet}</p>` +
      '<div class="ufcm-row-flex">' +
        '<label>新しいカポ位置:</label>' +
        `<input type="number" min="-12" max="12" step="1" value="${initialCapo}" class="ufcm-capo-input">` +
        `<span class="ufcm-hint">現在のカポ: ${currentCapo}</span>` +
      '</div>' +
      '<p class="ufcm-hint">この行から下のコード表示が、新しいカポ位置で弾く想定に切り替わります。</p>' +
      '<div class="ufcm-actions">' +
        (existing ? '<button type="button" class="ufcm-btn-danger">削除</button>' : '') +
        '<button type="button" class="ufcm-btn-cancel">キャンセル</button>' +
        '<button type="button" class="ufcm-btn-primary">保存</button>' +
      '</div>';
    backdrop.appendChild(modal);
    document.body.appendChild(backdrop);

    const input = modal.querySelector('.ufcm-capo-input');
    setTimeout(() => { input.focus(); input.select(); }, 0);

    modal.querySelector('.ufcm-btn-cancel').addEventListener('click', closeModal);
    if (existing) {
      modal.querySelector('.ufcm-btn-danger').addEventListener('click', async () => {
        markers = markers.filter(m => m.rowIndex !== rowIndex);
        await saveMarkers(songId, markers);
        closeModal();
        applyMarkers();
      });
    }
    modal.querySelector('.ufcm-btn-primary').addEventListener('click', async () => {
      const v = parseInt(input.value, 10);
      if (isNaN(v)) return;
      const newMarker = { rowIndex, lyricSnippet: lyric.slice(0, 80), newCapo: v };
      const idx = markers.findIndex(m => m.rowIndex === rowIndex);
      if (idx >= 0) markers[idx] = newMarker;
      else markers.push(newMarker);
      await saveMarkers(songId, markers);
      closeModal();
      applyMarkers();
    });

    function onKeyDown(e) {
      if (e.key === 'Escape') {
        closeModal();
      } else if (e.key === 'Enter' && modal.contains(e.target)) {
        e.preventDefault();
        modal.querySelector('.ufcm-btn-primary').click();
      }
    }
    document.addEventListener('keydown', onKeyDown);
    backdrop._onKeyDown = onKeyDown;
  }

  // ---------- FAB（編集モード切替） ----------
  function ensureFab() {
    if (document.querySelector('.ufcm-fab')) return;
    const fab = document.createElement('button');
    fab.type = 'button';
    fab.className = 'ufcm-fab';
    fab.textContent = '🎸 カポ移動を編集';
    fab.addEventListener('click', () => {
      const on = document.body.classList.toggle('ufcm-edit-mode');
      fab.classList.toggle('ufcm-active', on);
      fab.textContent = on ? '✓ 編集を終了' : '🎸 カポ移動を編集';
    });
    document.body.appendChild(fab);
  }

  // ---------- 監視 ----------
  function isExternalMutation(mutations) {
    return mutations.some(mu => {
      if (mu.type === 'attributes') return true;
      if (mu.type === 'childList') {
        const allOurs = nodes => Array.from(nodes).every(n =>
          n.nodeType !== 1 ||
          (n.classList && (n.classList.contains('ufcm-marker-banner') || n.classList.contains('ufcm-row-btn')))
        );
        if (!allOurs(mu.addedNodes) || !allOurs(mu.removedNodes)) return true;
      }
      return false;
    });
  }

  function scheduleApply() {
    clearTimeout(applyTimer);
    applyTimer = setTimeout(() => {
      songPrefersFlat = null;
      applyMarkers();
    }, 60);
  }

  function startObserving() {
    const sheet = getSheet();
    if (!sheet) return false;
    if (observer) observer.disconnect();
    observer = new MutationObserver(mutations => {
      if (isExternalMutation(mutations)) scheduleApply();
    });
    observer.observe(sheet, {
      childList: true,
      subtree: false,
      attributes: true,
      attributeFilter: ['capo', 'chord-base']
    });
    return true;
  }

  async function init() {
    songId = getSongId();
    if (!songId) return;
    markers = await loadMarkers(songId);
    ensureFab();
    if (!startObserving()) {
      const wait = new MutationObserver(() => {
        if (getSheet()) {
          wait.disconnect();
          startObserving();
          scheduleApply();
        }
      });
      wait.observe(document.body, { childList: true, subtree: true });
    }
    scheduleApply();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
