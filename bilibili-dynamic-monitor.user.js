// ==UserScript==
// @name         B站UP主动态监控
// @namespace    https://github.com/xicheng48/bilibili-dynamic-monitor
// @version      2.3.0
// @description  监控指定UP主的B站动态，新动态按通知队列冷却提醒，支持测试按钮，历史时间按北京时间显示
// @author       XiCheng148
// @match        https://space.bilibili.com/*/dynamic
// @grant        GM_notification
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// @license      MIT
// ==/UserScript==

(function () {
  'use strict';

  const UID = window.location.pathname.split('/')[1] || '';
  if (!/^\d+$/.test(UID)) {
    console.warn('[动态监控] 无法从 URL 提取 UID');
    return;
  }

  const STORAGE_KEY = `bilibili_monitor_seen_${UID}`;
  const NOTIFY_QUEUE_KEY = `bilibili_monitor_notify_queue_${UID}`;

  const DB_NAME = 'BilibiliDynamicMonitor';
  const DB_VERSION = 1;
  const STORE_NAME = 'dynamics';

  const API_BASE = 'https://api.bilibili.com';
  const SPACE_FEED_PATH = '/x/polymer/web-dynamic/v1/feed/space';
  const DETAIL_PATH = '/x/polymer/web-dynamic/v1/detail';

  const DISPLAY_TIME_ZONE = 'Asia/Shanghai';

  const TYPE_LABELS = {
    DYNAMIC_TYPE_AV: '视频',
    DYNAMIC_TYPE_DRAW: '图文',
    DYNAMIC_TYPE_ARTICLE: '专栏',
    DYNAMIC_TYPE_FORWARD: '转发',
    DYNAMIC_TYPE_WORD: '文字',
    DYNAMIC_TYPE_LIVE_RCMD: '直播',
    DYNAMIC_TYPE_PGC: '番剧',
    DYNAMIC_TYPE_MEDIALIST: '收藏夹',
  };

  const initialQueue = GM_getValue(NOTIFY_QUEUE_KEY, []) || [];

  let config = {
    interval: GM_getValue('monitor_interval', 3),
    notifyCooldown: GM_getValue('monitor_notify_cooldown', 5),
    running: true,
    minimized: false,
  };

  let state = {
    seenIds: new Set(GM_getValue(STORAGE_KEY, []) || []),

    newCount: 0,
    chargingCount: 0,

    lastCheck: null,
    lastError: null,
    statusText: '等待首次检查...',

    consecutiveErrors: 0,
    currentInterval: config.interval,
    timer: null,
    checking: false,

    avatarUrl: '',
    authorName: '',

    db: null,
    totalStored: 0,

    notificationQueue: Array.isArray(initialQueue) ? initialQueue : [],
    queuedNotifyIds: new Set(
      (Array.isArray(initialQueue) ? initialQueue : [])
        .map((x) => x && x.id)
        .filter(Boolean)
    ),
    notifying: false,
    notifyTimer: null,
    lastNotifyAt: 0,
  };

  function openDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);

      req.onupgradeneeded = (e) => {
        const db = e.target.result;

        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, {
            keyPath: 'id',
          });

          store.createIndex('uid', 'uid', {
            unique: false,
          });

          store.createIndex('timestamp', 'timestamp', {
            unique: false,
          });

          store.createIndex('isOnlyFans', 'isOnlyFans', {
            unique: false,
          });
        }
      };

      req.onsuccess = (e) => {
        state.db = e.target.result;
        resolve(state.db);
      };

      req.onerror = (e) => {
        reject(e.target.error);
      };
    });
  }

  function dbSave(record) {
    return new Promise((resolve, reject) => {
      if (!state.db) {
        resolve();
        return;
      }

      const tx = state.db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.put(record);

      req.onsuccess = () => resolve();
      req.onerror = (e) => reject(e.target.error);
    });
  }

  function dbCount() {
    return new Promise((resolve, reject) => {
      if (!state.db) {
        resolve(0);
        return;
      }

      const tx = state.db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const idx = store.index('uid');
      const req = idx.count(UID);

      req.onsuccess = () => resolve(req.result);
      req.onerror = (e) => reject(e.target.error);
    });
  }

  function dbGetAll(limit = 100) {
    return new Promise((resolve, reject) => {
      if (!state.db) {
        resolve([]);
        return;
      }

      const tx = state.db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const idx = store.index('timestamp');
      const results = [];

      const req = idx.openCursor(null, 'prev');

      req.onsuccess = (e) => {
        const cursor = e.target.result;

        if (!cursor || results.length >= limit) {
          resolve(results);
          return;
        }

        const record = cursor.value;

        if (record && record.uid === UID) {
          results.push(record);
        }

        cursor.continue();
      };

      req.onerror = (e) => reject(e.target.error);
    });
  }

  function saveSeenIds() {
    const arr = Array.from(state.seenIds).slice(-500);
    GM_setValue(STORAGE_KEY, arr);
  }

  function saveNotificationQueue() {
    GM_setValue(NOTIFY_QUEUE_KEY, state.notificationQueue || []);
  }

  function stripHtml(s) {
    const div = document.createElement('div');
    div.innerHTML = s || '';
    return (div.textContent || div.innerText || '').trim();
  }

  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  function zonedParts(timestamp) {
    const date = new Date(Number(timestamp) || Date.now());

    const parts = new Intl.DateTimeFormat('zh-CN', {
      timeZone: DISPLAY_TIME_ZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(date);

    const out = {};

    for (const p of parts) {
      if (p.type !== 'literal') {
        out[p.type] = p.value;
      }
    }

    return out;
  }

  function dayNumberInDisplayTZ(parts) {
    return Math.floor(
      Date.UTC(
        Number(parts.year),
        Number(parts.month) - 1,
        Number(parts.day)
      ) / 86400000
    );
  }

  function formatDynamicTime(timestamp) {
    if (!timestamp) return '';

    const p = zonedParts(timestamp);
    const n = zonedParts(Date.now());

    const diff = dayNumberInDisplayTZ(n) - dayNumberInDisplayTZ(p);
    const hm = `${p.hour}:${p.minute}`;

    if (diff === 0) return `今天 ${hm}`;
    if (diff === 1) return `昨天 ${hm}`;

    if (p.year === n.year) {
      return `${p.month}-${p.day} ${hm}`;
    }

    return `${p.year}-${p.month}-${p.day} ${hm}`;
  }

  function formatCheckTime(date = new Date()) {
    return date.toLocaleTimeString('zh-CN', {
      hour12: false,
    });
  }

  async function apiFetch(path, params = {}) {
    const qs = new URLSearchParams(
      Object.fromEntries(
        Object.entries(params).map(([k, v]) => [k, String(v)])
      )
    ).toString().replace(/\+/g, '%20');

    const url = `${API_BASE}${path}?${qs}`;

    const res = await fetch(url, {
      credentials: 'include',
    });

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }

    const json = await res.json();

    if (json.code !== 0) {
      throw new Error(`API code ${json.code}: ${json.message || ''}`);
    }

    return json.data;
  }

  async function fetchDetail(id) {
    try {
      return await apiFetch(DETAIL_PATH, {
        id,
        timezone_offset: -480,
      });
    } catch {
      return null;
    }
  }

  async function fetchOpusTitle(id) {
    try {
      const res = await fetch(`https://www.bilibili.com/opus/${id}`, {
        credentials: 'include',
      });

      const html = await res.text();
      const idx = html.indexOf('__INITIAL_STATE__');

      if (idx < 0) return null;

      const eqIdx = html.indexOf('=', idx);
      const start = html.indexOf('{', eqIdx);

      let depth = 0;
      let end = start;

      for (let k = start; k < html.length; k++) {
        if (html[k] === '{') depth++;

        if (html[k] === '}') {
          depth--;

          if (depth === 0) {
            end = k + 1;
            break;
          }
        }
      }

      const data = JSON.parse(html.slice(start, end));
      const modules = data.detail && data.detail.modules;

      if (!Array.isArray(modules)) {
        return null;
      }

      let title = null;
      const contentParts = [];

      for (const mod of modules) {
        if (mod.module_title && mod.module_title.text) {
          title = mod.module_title.text;
        }

        if (mod.module_content && mod.module_content.paragraphs) {
          for (const p of mod.module_content.paragraphs) {
            if (p.text && p.text.nodes) {
              for (const node of p.text.nodes) {
                if (node.word && node.word.words) {
                  contentParts.push(node.word.words);
                }
              }
            }
          }
        }
      }

      return {
        title,
        content: contentParts.join('\n') || null,
      };
    } catch {
      return null;
    }
  }

  function parseDynamicBasic(item) {
    const modules = item.modules || {};
    const author = modules.module_author || {};
    const dynamic = modules.module_dynamic || {};
    const major = dynamic.major || {};
    const stat = modules.module_stat || {};
    const basic = item.basic || {};

    let url = item.id_str ? `https://t.bilibili.com/${item.id_str}` : '';

    const typeLabel = TYPE_LABELS[item.type] || '动态';
    const isOnlyFans = !!basic.is_only_fans;

    let feedTitle = '';
    let feedContent = '';
    let drawCount = 0;

    if (major.archive && major.archive.title) {
      feedTitle = major.archive.title;
      url = major.archive.jump_url ? `https:${major.archive.jump_url}` : url;
    }

    if (major.article && major.article.title) {
      feedTitle = major.article.title;
      url = major.article.jump_url ? `https:${major.article.jump_url}` : url;
    }

    if (dynamic.desc && dynamic.desc.text) {
      feedContent = stripHtml(dynamic.desc.text);
    }

    if (major.draw && major.draw.items) {
      drawCount = major.draw.items.length;
    }

    const needsDetail = !feedTitle && !feedContent;
    const timestamp = author.pub_ts ? author.pub_ts * 1000 : Date.now();

    return {
      id: item.id_str || '',
      uid: UID,

      author: author.name || '',
      avatar: author.face || '',

      type: typeLabel,
      typeRaw: item.type || '',

      url,
      isOnlyFans,

      feedTitle,
      feedContent,

      drawCount,
      needsDetail,

      title: feedTitle,
      content: feedContent,

      images: [],

      likes: (stat.like && stat.like.count) || 0,
      comments: (stat.comment && stat.comment.count) || 0,

      time: formatDynamicTime(timestamp),
      rawPubTime: author.pub_time || '',
      timestamp,
    };
  }

  async function enrichDynamic(parsed) {
    if (!parsed.needsDetail && parsed.isOnlyFans === false) {
      return parsed;
    }

    const detail = await fetchDetail(parsed.id);

    if (!detail || !detail.item) {
      return parsed;
    }

    const item = detail.item;
    const dm = item.modules && item.modules.module_dynamic;
    const major = dm && dm.major;

    const hasDesc = !!(
      dm &&
      dm.desc &&
      dm.desc.text &&
      stripHtml(dm.desc.text)
    );

    let hasDraw = false;
    let hasArchive = false;
    let hasOpus = false;

    if (major && major.archive && major.archive.title) {
      parsed.title = major.archive.title;
      hasArchive = true;
    }

    if (hasDesc) {
      parsed.content = stripHtml(dm.desc.text);

      if (!parsed.title) {
        parsed.title = parsed.content.slice(0, 60);
      }
    }

    if (major && major.opus) {
      hasOpus = true;

      if (major.opus.title && !parsed.title) {
        parsed.title = major.opus.title;
      }

      if (
        major.opus.summary &&
        major.opus.summary.text &&
        !parsed.content
      ) {
        parsed.content = stripHtml(major.opus.summary.text);

        if (!parsed.title) {
          parsed.title = parsed.content.slice(0, 60);
        }
      }
    }

    if (major && major.draw && major.draw.items && major.draw.items.length > 0) {
      hasDraw = true;

      parsed.images = major.draw.items.map((x) => x.src || '');
      parsed.drawCount = major.draw.items.length;

      if (!parsed.content) {
        parsed.content = `[图片x${major.draw.items.length}]`;
      }

      if (!parsed.title) {
        parsed.title = parsed.content;
      }
    }

    if (item.type === 'DYNAMIC_TYPE_FORWARD' && item.orig) {
      const origAuthor = item.orig.modules?.module_author?.name || '';
      const origText = item.orig.modules?.module_dynamic?.desc?.text || '';

      if (origText) {
        parsed.content = `转发 @${origAuthor}: ${stripHtml(origText).slice(0, 100)}`;
      }

      if (!parsed.title) {
        parsed.title = origText ? `转发 @${origAuthor}` : '[转发动态]';
      }
    }

    if (!parsed.title || parsed.title.startsWith('[')) {
      const opus = await fetchOpusTitle(parsed.id);

      if (opus) {
        if (opus.title) {
          parsed.title = opus.title;
        }

        if (opus.content) {
          if (!parsed.content || parsed.content.startsWith('[')) {
            parsed.content = opus.content;
          }

          if (!parsed.title) {
            parsed.title = opus.content.slice(0, 60);
          }
        }
      }
    }

    if (!parsed.title) {
      parsed.title = parsed.content ? parsed.content.slice(0, 60) : `${parsed.type}动态`;
    }

    if (parsed.typeRaw === 'DYNAMIC_TYPE_DRAW') {
      if (hasArchive) {
        parsed.type = '视频';
      } else if (hasDraw && hasDesc) {
        parsed.type = '图文';
      } else if (hasDraw) {
        parsed.type = '图片';
      } else if (hasDesc) {
        parsed.type = '文字';
      } else if (hasOpus) {
        parsed.type = '图文';
      }
    }

    return parsed;
  }

  function safeNotifyText(parsed) {
    const title = String(parsed?.title || '').trim();
    const content = String(parsed?.content || '').trim();
    const type = String(parsed?.type || '动态').trim();
    const time = String(parsed?.time || '').trim();

    if (title) return title;
    if (content) return content;

    if (parsed?.drawCount > 0) {
      return `[图片x${parsed.drawCount}]`;
    }

    if (time) {
      return `${time} 发布了一条${type}`;
    }

    if (parsed?.id) {
      return `检测到一条新的${type}，ID：${parsed.id}`;
    }

    return `检测到一条新的${type}`;
  }

  function sendNotificationNow(parsed) {
    const prefix = parsed?.isOnlyFans ? '⚡ ' : '';
    const author = String(parsed?.author || state.authorName || 'UP主').trim();
    const type = String(parsed?.type || '动态').trim();

    const notifyTitle = `${prefix}${author} 发布了${type}` || 'B站动态监控';
    const notifyBody = safeNotifyText(parsed) || '检测到一条新动态';

    const icon = parsed?.avatar || state.avatarUrl || 'https://www.bilibili.com/favicon.ico';
    const url = parsed?.url || `https://space.bilibili.com/${UID}/dynamic`;

    console.log('[动态监控] 发送通知:', parsed?.id, notifyTitle, notifyBody);

    if (typeof GM_notification === 'function') {
      try {
        GM_notification({
          title: notifyTitle,
          text: notifyBody,
          image: icon,
          highlight: true,
          timeout: 8000,
          onclick: () => {
            window.open(url, '_blank');
          },
        });

        return true;
      } catch (err) {
        console.warn('[动态监控] GM_notification 失败，尝试浏览器 Notification:', err);
      }
    }

    if ('Notification' in window) {
      if (Notification.permission === 'granted') {
        const n = new Notification(notifyTitle, {
          body: notifyBody,
          icon,
          tag: String(parsed?.id || Date.now()),
        });

        n.onclick = () => {
          window.open(url, '_blank');
          n.close();
        };

        return true;
      }

      if (Notification.permission !== 'denied') {
        Notification.requestPermission().then((perm) => {
          if (perm === 'granted') {
            sendNotificationNow(parsed);
          }
        });

        return true;
      }
    }

    console.warn('[动态监控] 无可用通知权限或通知接口，通知暂未发出');
    return false;
  }

  function enqueueNotification(parsed) {
    if (!parsed || !parsed.id) {
      console.warn('[动态监控] 无效通知数据，跳过入队:', parsed);
      return;
    }

    if (state.queuedNotifyIds.has(parsed.id)) {
      console.log('[动态监控] 通知已在队列中，跳过重复入队:', parsed.id);
      return;
    }

    state.notificationQueue.push(parsed);
    state.queuedNotifyIds.add(parsed.id);

    saveNotificationQueue();

    state.statusText = `已加入通知队列，剩余 ${state.notificationQueue.length} 条`;

    console.log(
      `[动态监控] 已加入通知队列: ${parsed.id}，当前队列 ${state.notificationQueue.length} 条`
    );

    updatePanel();
    processNotificationQueue();
  }

  function processNotificationQueue() {
    if (state.notifying) return;

    if (!state.notificationQueue || state.notificationQueue.length === 0) {
      updatePanel();
      return;
    }

    state.notifying = true;

    const now = Date.now();
    const cooldownMs = Math.max(0, Number(config.notifyCooldown || 0)) * 1000;
    const waitMs = Math.max(0, state.lastNotifyAt + cooldownMs - now);

    if (state.notifyTimer) {
      clearTimeout(state.notifyTimer);
      state.notifyTimer = null;
    }

    state.statusText = waitMs > 0
      ? `通知冷却中，${Math.ceil(waitMs / 1000)} 秒后发送下一条`
      : '正在发送下一条通知...';

    updatePanel();

    state.notifyTimer = setTimeout(() => {
      const parsed = state.notificationQueue[0] || {};

      try {
        const ok = sendNotificationNow(parsed);

        if (ok) {
          state.lastNotifyAt = Date.now();

          state.notificationQueue.shift();

          if (parsed.id) {
            state.queuedNotifyIds.delete(parsed.id);
          }

          saveNotificationQueue();

          state.statusText = state.notificationQueue.length > 0
            ? `已通知 1 条，队列剩余 ${state.notificationQueue.length} 条`
            : '通知队列已清空';
        } else {
          state.statusText = '通知暂未发出，已保留在队列中';
          console.warn('[动态监控] 通知未成功发送，保留在队列中:', parsed);
        }
      } catch (err) {
        state.statusText = '通知发送异常，已保留在队列中';
        console.warn('[动态监控] 通知发送失败，稍后继续:', err);
      } finally {
        state.notifying = false;
        updatePanel();

        if (state.notificationQueue.length > 0) {
          processNotificationQueue();
        }
      }
    }, waitMs);
  }

  function scheduleNext() {
    if (state.timer) {
      clearTimeout(state.timer);
    }

    if (!config.running) {
      return;
    }

    state.timer = setTimeout(() => {
      checkDynamics('auto');
    }, state.currentInterval * 1000);
  }

  function manualCheck() {
    if (state.checking) {
      state.statusText = '正在检查中，请稍等...';
      updatePanel();
      return;
    }

    if (state.timer) {
      clearTimeout(state.timer);
    }

    checkDynamics('manual');
  }

  async function checkDynamics(source = 'auto') {
    if (!config.running && source !== 'manual') {
      return;
    }

    if (state.checking) {
      state.statusText = '上一次检查还没结束，本次已合并';
      console.log('[动态监控] 上一次检查还没结束，本次触发已合并，避免重复请求');
      updatePanel();
      return;
    }

    state.checking = true;
    state.statusText = source === 'manual' ? '手动检查中...' : '自动检查中...';

    updatePanel();

    try {
      const data = await apiFetch(SPACE_FEED_PATH, {
        host_mid: UID,
        timezone_offset: -480,
      });

      const items = data.items || [];
      const totalFromFeed = items.length;

      if (items.length === 0) {
        state.lastCheck = new Date();
        state.consecutiveErrors = 0;
        state.currentInterval = config.interval;
        state.statusText = '检查完成：接口返回 0 条动态';
        return;
      }

      const firstItem = items[0];
      const firstAuthor = (firstItem.modules && firstItem.modules.module_author) || {};

      if (firstAuthor.face && !state.avatarUrl) {
        state.avatarUrl = firstAuthor.face;
      }

      if (firstAuthor.name && !state.authorName) {
        state.authorName = firstAuthor.name;
      }

      const newDynamics = [];

      for (const item of items) {
        const id = item.id_str;

        if (!id) continue;
        if (state.seenIds.has(id)) continue;
        if (state.queuedNotifyIds.has(id)) continue;

        newDynamics.push(item);
      }

      if (state.seenIds.size === 0) {
        for (const item of items) {
          if (item.id_str) {
            state.seenIds.add(item.id_str);
          }
        }

        saveSeenIds();

        state.statusText = `初始化完成：已记录最近 ${items.length} 条，不通知历史内容`;

        console.log(`[动态监控] 初始化完成，已记录 ${items.length} 条动态，不通知历史内容`);
      } else if (newDynamics.length > 0) {
        console.log(`[动态监控] 发现 ${newDynamics.length} 条新动态，开始解析并排队通知`);

        state.statusText = `发现 ${newDynamics.length} 条新动态，正在解析...`;
        updatePanel();

        for (const item of newDynamics) {
          let parsed = parseDynamicBasic(item);
          parsed = await enrichDynamic(parsed);

          state.seenIds.add(parsed.id);
          state.newCount++;

          if (parsed.isOnlyFans) {
            state.chargingCount++;
          }

          await dbSave(parsed);

          enqueueNotification(parsed);
        }

        saveSeenIds();

        state.statusText = `检查完成：新增 ${newDynamics.length} 条，已进入通知队列`;
      } else {
        state.statusText = `检查完成：没有新动态，接口返回 ${totalFromFeed} 条`;
      }

      state.lastCheck = new Date();
      state.consecutiveErrors = 0;
      state.currentInterval = config.interval;
      state.lastError = null;
      state.totalStored = await dbCount();
    } catch (err) {
      state.consecutiveErrors++;
      state.lastError = `${formatCheckTime()} ${err.message}`;

      const backoff = Math.min(
        config.interval * Math.pow(2, state.consecutiveErrors),
        120
      );

      state.currentInterval = backoff;
      state.statusText = `检查失败：${err.message}，${backoff}s 后重试`;

      console.warn(
        `[动态监控] 第${state.consecutiveErrors}次失败，退避到 ${backoff}s:`,
        err.message
      );
    } finally {
      state.checking = false;
      updatePanel();
      scheduleNext();
    }
  }

  function createPanel() {
    const panel = document.createElement('div');
    panel.id = 'dynamic-monitor-panel';

    panel.innerHTML = `
<style>
  #dynamic-monitor-panel {
    position: fixed;
    top: 80px;
    right: 20px;
    z-index: 999999;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    font-size: 13px;
    color: #333;
    user-select: none;
    transition: all 0.2s ease;
  }

  #dm-box {
    background: #fff;
    border-radius: 12px;
    box-shadow: 0 4px 24px rgba(0,0,0,0.15);
    padding: 14px 16px;
    width: 320px;
    border: 1px solid #e8e8e8;
  }

  #dm-box.minimized {
    width: auto;
    padding: 8px 14px;
    border-radius: 20px;
  }

  .dm-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 10px;
    font-weight: 600;
    font-size: 14px;
  }

  .dm-header .dm-status {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .dm-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    display: inline-block;
  }

  .dm-dot.running {
    background: #52c41a;
    animation: dm-pulse 2s infinite;
  }

  .dm-dot.paused {
    background: #faad14;
  }

  .dm-dot.error {
    background: #ff4d4f;
  }

  .dm-dot.checking {
    background: #1890ff;
    animation: dm-pulse 0.8s infinite;
  }

  @keyframes dm-pulse {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.35; }
  }

  .dm-min-btn {
    cursor: pointer;
    font-size: 16px;
    color: #999;
    background: none;
    border: none;
    padding: 0 2px;
    line-height: 1;
  }

  .dm-min-btn:hover {
    color: #333;
  }

  .dm-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin: 6px 0;
    font-size: 12px;
    color: #666;
  }

  .dm-row label {
    color: #999;
    min-width: 56px;
    flex-shrink: 0;
  }

  .dm-row span {
    text-align: right;
  }

  #dm-status-detail {
    text-align: right;
    line-height: 1.35;
    max-width: 220px;
    word-break: break-all;
  }

  .dm-select {
    border: 1px solid #d9d9d9;
    border-radius: 4px;
    padding: 2px 6px;
    font-size: 12px;
    background: #fff;
    cursor: pointer;
    outline: none;
  }

  .dm-select:focus {
    border-color: #00a1d6;
  }

  .dm-stats {
    display: flex;
    gap: 10px;
    margin: 8px 0;
    font-size: 12px;
    flex-wrap: wrap;
  }

  .dm-stat-item {
    display: flex;
    align-items: center;
    gap: 3px;
  }

  .dm-stat-num {
    font-weight: 700;
    font-size: 16px;
    color: #00a1d6;
  }

  .dm-stat-num.charging {
    color: #faad14;
  }

  .dm-stat-num.stored {
    color: #722ed1;
  }

  .dm-stat-num.queue {
    color: #13c2c2;
  }

  .dm-actions {
    display: flex;
    gap: 6px;
    margin-top: 10px;
    flex-wrap: wrap;
  }

  .dm-btn {
    flex: 1;
    min-width: 56px;
    padding: 5px 0;
    border: 1px solid #d9d9d9;
    border-radius: 6px;
    background: #fff;
    font-size: 12px;
    cursor: pointer;
    text-align: center;
    transition: all 0.15s;
  }

  .dm-btn:hover {
    border-color: #00a1d6;
    color: #00a1d6;
  }

  .dm-btn:disabled {
    cursor: not-allowed;
    opacity: 0.65;
  }

  .dm-btn.primary {
    background: #00a1d6;
    color: #fff;
    border-color: #00a1d6;
  }

  .dm-btn.primary:hover {
    background: #00b5e5;
  }

  .dm-btn.danger {
    color: #ff4d4f;
    border-color: #ff4d4f;
  }

  .dm-btn.danger:hover {
    background: #fff1f0;
  }

  .dm-error {
    margin-top: 6px;
    font-size: 11px;
    color: #ff4d4f;
    word-break: break-all;
    max-height: 32px;
    overflow: hidden;
  }

  .dm-mini-text {
    font-size: 12px;
    color: #666;
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .dm-history-overlay {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    bottom: 0;
    background: rgba(0,0,0,0.4);
    z-index: 9999999;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .dm-history-modal {
    background: #fff;
    border-radius: 12px;
    width: 640px;
    max-height: 76vh;
    display: flex;
    flex-direction: column;
    box-shadow: 0 8px 40px rgba(0,0,0,0.2);
  }

  .dm-history-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 14px 18px;
    border-bottom: 1px solid #f0f0f0;
    font-weight: 600;
    font-size: 14px;
  }

  .dm-history-list {
    flex: 1;
    overflow-y: auto;
    padding: 8px 0;
  }

  .dm-history-item {
    padding: 10px 18px;
    border-bottom: 1px solid #f5f5f5;
    font-size: 12px;
    cursor: pointer;
    transition: background 0.1s;
  }

  .dm-history-item:hover {
    background: #f7f7f7;
  }

  .dm-hi-top {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-bottom: 4px;
  }

  .dm-hi-type {
    font-size: 11px;
    padding: 1px 6px;
    border-radius: 3px;
    background: #f0f0f0;
    color: #666;
    flex-shrink: 0;
  }

  .dm-hi-type.charging {
    background: #fff7e6;
    color: #d48806;
  }

  .dm-hi-time {
    color: #999;
    font-size: 11px;
    margin-left: auto;
    min-width: 88px;
    text-align: right;
    flex-shrink: 0;
  }

  .dm-hi-title {
    font-weight: 500;
    color: #333;
    margin-bottom: 2px;
    line-height: 1.4;
  }

  .dm-hi-content {
    color: #888;
    font-size: 11px;
    line-height: 1.4;
    max-height: 36px;
    overflow: hidden;
  }
</style>

<div id="dm-box">
  <div id="dm-full">
    <div class="dm-header">
      <span class="dm-status">
        <span class="dm-dot running" id="dm-dot"></span>
        <span>B站动态监控</span>
      </span>
      <button class="dm-min-btn" id="dm-minimize" title="最小化">—</button>
    </div>

    <div class="dm-row">
      <label>UID</label>
      <span id="dm-uid">${UID.length > 10 ? UID.slice(0, 6) + '..' + UID.slice(-4) : UID}</span>
    </div>

    <div class="dm-row">
      <label>检查</label>
      <select class="dm-select" id="dm-interval">
        <option value="3" ${config.interval === 3 ? 'selected' : ''}>3 秒</option>
        <option value="5" ${config.interval === 5 ? 'selected' : ''}>5 秒</option>
        <option value="10" ${config.interval === 10 ? 'selected' : ''}>10 秒</option>
        <option value="15" ${config.interval === 15 ? 'selected' : ''}>15 秒</option>
        <option value="30" ${config.interval === 30 ? 'selected' : ''}>30 秒</option>
        <option value="60" ${config.interval === 60 ? 'selected' : ''}>60 秒</option>
        <option value="120" ${config.interval === 120 ? 'selected' : ''}>120 秒</option>
      </select>
    </div>

    <div class="dm-row">
      <label>通知冷却</label>
      <select class="dm-select" id="dm-notify-cooldown">
        <option value="1" ${config.notifyCooldown === 1 ? 'selected' : ''}>1 秒</option>
        <option value="2" ${config.notifyCooldown === 2 ? 'selected' : ''}>2 秒</option>
        <option value="3" ${config.notifyCooldown === 3 ? 'selected' : ''}>3 秒</option>
        <option value="5" ${config.notifyCooldown === 5 ? 'selected' : ''}>5 秒</option>
        <option value="8" ${config.notifyCooldown === 8 ? 'selected' : ''}>8 秒</option>
        <option value="10" ${config.notifyCooldown === 10 ? 'selected' : ''}>10 秒</option>
        <option value="15" ${config.notifyCooldown === 15 ? 'selected' : ''}>15 秒</option>
        <option value="30" ${config.notifyCooldown === 30 ? 'selected' : ''}>30 秒</option>
      </select>
    </div>

    <div class="dm-row">
      <label>上次</label>
      <span id="dm-last-check">等待中...</span>
    </div>

    <div class="dm-row">
      <label>状态</label>
      <span id="dm-status-detail">等待首次检查...</span>
    </div>

    <div class="dm-stats">
      <div class="dm-stat-item">新动态 <span class="dm-stat-num" id="dm-new-count">0</span></div>
      <div class="dm-stat-item">⚡充电 <span class="dm-stat-num charging" id="dm-charge-count">0</span></div>
      <div class="dm-stat-item">队列 <span class="dm-stat-num queue" id="dm-queue-count">0</span></div>
      <div class="dm-stat-item">存储 <span class="dm-stat-num stored" id="dm-stored-count">0</span></div>
    </div>

    <div class="dm-actions">
      <button class="dm-btn primary" id="dm-check">检查</button>
      <button class="dm-btn" id="dm-pause">暂停</button>
      <button class="dm-btn" id="dm-history">历史</button>
      <button class="dm-btn" id="dm-test-notify">测试+5</button>
      <button class="dm-btn danger" id="dm-reset">重置</button>
    </div>

    <div class="dm-error" id="dm-error" style="display:none;"></div>
  </div>

  <div id="dm-mini" style="display:none;">
    <div class="dm-mini-text">
      <span class="dm-dot running" id="dm-dot-mini"></span>
      <span id="dm-mini-label">监控中</span>
      <button class="dm-min-btn" id="dm-expand" title="展开" style="margin-left:6px;">+</button>
    </div>
  </div>
</div>
    `;

    document.body.appendChild(panel);

    document.getElementById('dm-minimize').onclick = () => toggleMinimize(true);
    document.getElementById('dm-expand').onclick = () => toggleMinimize(false);

    document.getElementById('dm-interval').onchange = (e) => {
      config.interval = parseInt(e.target.value, 10);
      GM_setValue('monitor_interval', config.interval);

      if (state.consecutiveErrors === 0) {
        state.currentInterval = config.interval;
      }

      state.statusText = `检查间隔已改为 ${config.interval} 秒`;

      scheduleNext();
      updatePanel();
    };

    document.getElementById('dm-notify-cooldown').onchange = (e) => {
      config.notifyCooldown = parseInt(e.target.value, 10);
      GM_setValue('monitor_notify_cooldown', config.notifyCooldown);

      state.statusText = `通知冷却已改为 ${config.notifyCooldown} 秒`;

      console.log(`[动态监控] 通知冷却已设置为 ${config.notifyCooldown}s`);

      if (state.notificationQueue.length > 0 && !state.notifying) {
        processNotificationQueue();
      }

      updatePanel();
    };

    document.getElementById('dm-check').onclick = manualCheck;
    document.getElementById('dm-pause').onclick = () => toggleRunning();
    document.getElementById('dm-history').onclick = () => showHistory();
    document.getElementById('dm-test-notify').onclick = () => addTestNotifications(5);
    document.getElementById('dm-reset').onclick = resetMonitor;

    if ('Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission();
    }
  }

  async function showHistory() {
    const existing = document.getElementById('dm-history-overlay');

    if (existing) {
      existing.remove();
      return;
    }

    const records = await dbGetAll(100);

    const overlay = document.createElement('div');
    overlay.id = 'dm-history-overlay';
    overlay.className = 'dm-history-overlay';

    const chargingBadge = (r) => {
      return r.isOnlyFans ? '<span class="dm-hi-type charging">⚡充电</span>' : '';
    };

    const itemsHtml = records.length === 0
      ? '<div style="padding:40px;text-align:center;color:#999;">暂无历史动态</div>'
      : records.map((r) => {
        const displayTime = formatDynamicTime(r.timestamp);
        const displayTitle = r.title || '(无标题)';
        const displayContent = r.content && r.content !== r.title
          ? r.content.slice(0, 140)
          : '';

        return `
        <div class="dm-history-item" data-url="${escapeHtml(r.url)}">
          <div class="dm-hi-top">
            <span class="dm-hi-type">${escapeHtml(r.type)}</span>
            ${chargingBadge(r)}
            <span class="dm-hi-time">${escapeHtml(displayTime)}</span>
          </div>
          <div class="dm-hi-title">${escapeHtml(displayTitle)}</div>
          ${displayContent ? `<div class="dm-hi-content">${escapeHtml(displayContent)}</div>` : ''}
          ${r.drawCount > 0 ? `<div style="font-size:11px;color:#bbb;margin-top:2px;">📎 图片x${r.drawCount}</div>` : ''}
        </div>`;
      }).join('');

    overlay.innerHTML = `
      <div class="dm-history-modal">
        <div class="dm-history-header">
          <span>历史动态 (${records.length}条，时间为北京时间)</span>
          <button class="dm-min-btn" id="dm-history-close" style="font-size:20px;">×</button>
        </div>
        <div class="dm-history-list">${itemsHtml}</div>
      </div>
    `;

    document.body.appendChild(overlay);

    overlay.onclick = (e) => {
      if (e.target === overlay) {
        overlay.remove();
      }
    };

    document.getElementById('dm-history-close').onclick = () => overlay.remove();

    overlay.querySelectorAll('.dm-history-item').forEach((el) => {
      el.onclick = () => {
        const url = el.getAttribute('data-url');

        if (url) {
          window.open(url, '_blank');
        }
      };
    });
  }

  function toggleMinimize(toMini) {
    config.minimized = toMini;

    document.getElementById('dm-full').style.display = toMini ? 'none' : 'block';
    document.getElementById('dm-mini').style.display = toMini ? 'block' : 'none';

    const box = document.getElementById('dm-box');

    if (toMini) {
      box.classList.add('minimized');
    } else {
      box.classList.remove('minimized');
    }
  }

  function toggleRunning() {
    config.running = !config.running;

    if (config.running) {
      state.statusText = '已继续监控';
      scheduleNext();
    } else {
      state.statusText = '已暂停自动检查；通知队列仍会继续发送';

      if (state.timer) {
        clearTimeout(state.timer);
      }
    }

    updatePanel();
  }

  function resetMonitor() {
    state.seenIds = new Set();
    state.newCount = 0;
    state.chargingCount = 0;

    state.notificationQueue = [];
    state.queuedNotifyIds = new Set();

    saveNotificationQueue();

    if (state.notifyTimer) {
      clearTimeout(state.notifyTimer);
      state.notifyTimer = null;
    }

    state.notifying = false;

    state.statusText = '已重置记录和通知队列；下次检查会重新初始化';

    saveSeenIds();
    updatePanel();

    console.log('[动态监控] 已重置记录和通知队列');
  }

  function addTestNotifications(count = 5) {
    const batchId = Date.now();

    for (let i = 1; i <= count; i++) {
      const now = Date.now();

      enqueueNotification({
        id: `test_${batchId}_${i}_${Math.random().toString(36).slice(2)}`,
        uid: UID,

        author: state.authorName || '测试UP主',
        avatar: state.avatarUrl || '',

        type: '测试',
        typeRaw: 'TEST',

        url: `https://space.bilibili.com/${UID}/dynamic`,

        isOnlyFans: i % 3 === 0,

        title: `测试通知 ${i} / ${count}`,
        content: `这是第 ${i} 条测试通知，用来验证队列冷却。当前冷却间隔：${config.notifyCooldown} 秒。`,

        images: [],

        likes: 0,
        comments: 0,

        time: formatDynamicTime(now),
        rawPubTime: '',
        timestamp: now,

        drawCount: 0,
      });
    }

    state.statusText = `已连续添加 ${count} 条测试通知，当前队列 ${state.notificationQueue.length} 条`;

    updatePanel();

    console.log(`[动态监控] 已连续添加 ${count} 条测试通知`);
  }

  function updatePanel() {
    const dot = document.getElementById('dm-dot');
    const dotMini = document.getElementById('dm-dot-mini');
    const pauseBtn = document.getElementById('dm-pause');
    const miniLabel = document.getElementById('dm-mini-label');
    const checkBtn = document.getElementById('dm-check');

    if (!dot) return;

    const statusClass = state.checking
      ? 'checking'
      : !config.running
        ? 'paused'
        : state.consecutiveErrors >= 3
          ? 'error'
          : 'running';

    dot.className = 'dm-dot ' + statusClass;

    if (dotMini) {
      dotMini.className = 'dm-dot ' + statusClass;
    }

    if (pauseBtn) {
      pauseBtn.textContent = config.running ? '暂停' : '继续';
      pauseBtn.className = config.running ? 'dm-btn' : 'dm-btn primary';
    }

    if (checkBtn) {
      checkBtn.textContent = state.checking ? '检查中' : '检查';
      checkBtn.disabled = state.checking;
    }

    const lastEl = document.getElementById('dm-last-check');

    if (lastEl) {
      lastEl.textContent = state.lastCheck ? formatCheckTime(state.lastCheck) : '等待中...';
    }

    const statusEl = document.getElementById('dm-status-detail');

    if (statusEl) {
      statusEl.textContent = state.statusText || '';
    }

    const newEl = document.getElementById('dm-new-count');

    if (newEl) {
      newEl.textContent = state.newCount;
    }

    const chargeEl = document.getElementById('dm-charge-count');

    if (chargeEl) {
      chargeEl.textContent = state.chargingCount;
    }

    const queueEl = document.getElementById('dm-queue-count');

    if (queueEl) {
      queueEl.textContent = state.notificationQueue.length;
    }

    const storedEl = document.getElementById('dm-stored-count');

    if (storedEl) {
      storedEl.textContent = state.totalStored;
    }

    const errEl = document.getElementById('dm-error');

    if (errEl) {
      if (state.lastError) {
        errEl.style.display = 'block';
        errEl.textContent = state.lastError;
      } else {
        errEl.style.display = 'none';
      }
    }

    if (miniLabel) {
      const statusText = state.checking
        ? '检查中'
        : !config.running
          ? '已暂停'
          : state.consecutiveErrors >= 3
            ? '异常'
            : '监控中';

      miniLabel.textContent = `${statusText} | 新${state.newCount} ⚡${state.chargingCount} 队列${state.notificationQueue.length}`;
    }
  }

  async function init() {
    console.log(
      `[动态监控] 启动 - UID: ${UID}, 检查间隔: ${config.interval}s, 通知冷却: ${config.notifyCooldown}s`
    );

    try {
      await openDB();

      state.totalStored = await dbCount();

      console.log(`[动态监控] IndexedDB 就绪，已存储 ${state.totalStored} 条`);
    } catch (err) {
      console.warn('[动态监控] IndexedDB 初始化失败:', err);

      state.statusText = `IndexedDB 初始化失败：${err.message || err}`;
    }

    createPanel();
    updatePanel();

    if (state.notificationQueue.length > 0) {
      console.log(
        `[动态监控] 检测到上次遗留的通知队列 ${state.notificationQueue.length} 条，继续依次通知`
      );

      state.statusText = `发现遗留通知队列 ${state.notificationQueue.length} 条，继续发送`;

      processNotificationQueue();
    }

    checkDynamics('auto');
  }

  GM_registerMenuCommand('动态监控：立即检查', manualCheck);

  GM_registerMenuCommand('动态监控：重置记录和通知队列', resetMonitor);

  GM_registerMenuCommand('动态监控：查看历史', () => {
    showHistory();
  });

  GM_registerMenuCommand('动态监控：测试通知队列 +5', () => {
    addTestNotifications(5);
  });

  GM_registerMenuCommand('动态监控：测试通知队列 +20', () => {
    addTestNotifications(20);
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();