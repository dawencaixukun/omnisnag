/**
 * OmniSnag - Offscreen Worker Engine
 * Handles HLS/M3U8 parsing, AES-128 decryption, parallel TS segment fetching, and mux.js MP4 transmuxing.
 */

// Active download tasks: taskId -> AbortController
const activeTasks = new Map();

// 注入凭据的方式：fetch 的 Headers 里设 'cookie'/'referer' 会被浏览器静默丢弃
// （实测发出的请求既无 Cookie 也无 Referer），必须用 declarativeNetRequest 的会话规则。
//
// 关键约束：离屏文档只被允许访问 chrome.runtime，拿不到 declarativeNetRequest——
// 所以真正装规则的动作必须交给后台 service worker 做，这里只负责转发。
function dnrrInstall(mediaItem, owner) {
  return new Promise((resolve) => {
    // owner 隔离：每个下载任务只清自己的 DNR 规则，避免并发任务互相撤掉凭据
    chrome.runtime.sendMessage({ type: 'DNR_INSTALL', mediaItem, owner }, (res) => {
      void chrome.runtime.lastError;
      resolve(res || { success: false });
    });
  });
}

function dnrClear(owner) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: 'DNR_CLEAR', owner }, (res) => {
      void chrome.runtime.lastError;
      resolve(res || { success: false });
    });
  });
}

// 兼容旧调用名（下面的下载流程里用的是 installDnrHeaders / clearDnrHeaders）
async function installDnrHeaders(mediaItem, owner) {
  return dnrrInstall(mediaItem, owner);
}

async function clearDnrHeaders(owner) {
  return dnrClear(owner);
}

// Helper: Custom fetch with auth headers and timeout
async function fetchWithHeaders(url, headers = {}, options = {}) {
  const reqHeaders = new Headers();
  if (headers) {
    for (const [k, v] of Object.entries(headers)) {
      if (v && typeof v === 'string') {
        try {
          reqHeaders.set(k, v);
        } catch (e) {
          // Some forbidden header names in browser fetch
        }
      }
    }
  }

  const timeout = options.timeout || 30000;
  const controller = new AbortController();
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();          // 必须 abort 内部 controller；直接 abort 调用方的 signal 不会中断本次 fetch
  }, timeout);

  // 把调用方的取消信号「链接」到内部 controller：既保留超时能力，也响应任务取消
  const externalSignal = options.signal;
  let onExternalAbort = null;
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else {
      onExternalAbort = () => controller.abort();
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  try {
    const res = await fetch(url, {
      method: options.method || 'GET',
      headers: reqHeaders,
      signal: controller.signal,
      // include：offscreen 文档带扩展源，对受保护站点不一定有会话 cookie，
      // 但至少能在同源/已授权场景带上；跨站凭据的兜底由上面的 DNR 规则负责。
      credentials: 'include'
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${res.statusText}`);
    }
    return res;
  } catch (err) {
    if (timedOut) {
      throw new Error(`请求超时（${Math.round(timeout / 1000)}s）: ${url}`);
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
    if (onExternalAbort && externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}
// 按站点限速：同一 host 两次请求至少间隔 intervalMs，不同站点互不阻塞。
// （旧的全局闸门会把 6 个并发 worker 压成约 1 请求/秒，整体下载慢一个数量级。）
const _lastReqByHost = new Map();
const _rateChains = new Map();
function rateGate(intervalMs, url) {
  if (!intervalMs || intervalMs <= 0) return Promise.resolve();
  let host = '*';
  try { host = new URL(url, self.location.href).host || '*'; } catch (e) {}
  const prev = _rateChains.get(host) || Promise.resolve();
  const next = prev.then(async () => {
    const last = _lastReqByHost.get(host) || 0;
    const waitMs = last + intervalMs - Date.now();
    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
    _lastReqByHost.set(host, Date.now());
  });
  _rateChains.set(host, next.catch(() => {}));
  return next;
}
// 有 EXT-X-BYTERANGE 的分片：同一 URL 可能承载多段字节，必须带 Range 请求
function segmentRequestHeaders(baseHeaders, seg) {
  const base = baseHeaders || {};
  if (!seg || !seg.byteRange) return base;
  const offset = Math.max(0, Number(seg.byteRange.offset) || 0);
  const length = Math.max(0, Number(seg.byteRange.length) || 0);
  if (!length) return base;
  return { ...base, Range: `bytes=${offset}-${offset + length - 1}` };
}
// Parse M3U8 content
function parseM3u8(content, baseUrl) {
  const lines = content.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (!lines.some(l => l.startsWith('#EXTM3U'))) {
    throw new Error('Not a valid M3U8 file (missing #EXTM3U)');
  }

  // Check if Master Playlist
  const isMaster = lines.some(l => l.startsWith('#EXT-X-STREAM-INF'));
  if (isMaster) {
    const variants = [];
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].startsWith('#EXT-X-STREAM-INF:')) {
        const info = lines[i];
        const resMatch = info.match(/RESOLUTION=(\d+x\d+)/i);
        const bwMatch = info.match(/BANDWIDTH=(\d+)/i);
        const nextLine = lines[i + 1];
        if (nextLine && !nextLine.startsWith('#')) {
          variants.push({
            resolution: resMatch ? resMatch[1] : 'Unknown',
            bandwidth: bwMatch ? parseInt(bwMatch[1], 10) : 0,
            url: new URL(nextLine, baseUrl).href
          });
        }
      }
    }
    return { isMaster: true, variants };
  }

  // Media Playlist
  let keyInfo = null;
  let initSegmentUrl = null;
  let initSegmentByteRange = null;
  const segments = [];
  let currentDuration = 0;
  let segmentIndex = 0;
  let pendingByteRange = null;
  let pendingDiscontinuity = false;
  let isVOD = false;
  const lastRangeEndByUrl = new Map();

  function parseByteRangeSpec(text) {
    // 语法：<length>[@<offset>]；省略 offset 时表示紧接同一资源上一段
    const m = String(text || '').match(/^(\d+)(?:@(\d+))?$/);
    if (!m) return null;
    return { length: parseInt(m[1], 10), offset: m[2] == null ? null : parseInt(m[2], 10) };
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('#EXT-X-MAP:')) {
      // fMP4/CMAF：初始化段（moov）单独一个文件，必须下载并置于所有分片之前
      const mapMatch = line.match(/URI="([^"]+)"/i);
      if (mapMatch) initSegmentUrl = new URL(mapMatch[1], baseUrl).href;
      const mapRange = line.match(/BYTERANGE="([^"]+)"/i);
      if (mapRange) initSegmentByteRange = parseByteRangeSpec(mapRange[1]);
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingByteRange = parseByteRangeSpec(line.slice('#EXT-X-BYTERANGE:'.length));
    } else if (line.startsWith('#EXT-X-DISCONTINUITY')) {
      pendingDiscontinuity = true;
    } else if (line.startsWith('#EXT-X-ENDLIST')) {
      isVOD = true;
    } else if (line.startsWith('#EXT-X-KEY:')) {
      const methodMatch = line.match(/METHOD=([A-Z0-9-]+)/i);
      const uriMatch = line.match(/URI="([^"]+)"/i);
      const ivMatch = line.match(/IV=0x([0-9a-fA-F]+)/i);

      if (methodMatch && methodMatch[1] === 'NONE') {
        keyInfo = null;  // 密钥作用域结束，后续分片是明文，不能沿用上一段的 key
      } else if (methodMatch) {
        keyInfo = {
          method: methodMatch[1],
          uri: uriMatch ? new URL(uriMatch[1], baseUrl).href : '',
          ivHex: ivMatch ? ivMatch[1] : null
        };
      }
    } else if (line.startsWith('#EXTINF:')) {
      const match = line.match(/#EXTINF:([\d.]+)/);
      currentDuration = match ? parseFloat(match[1]) : 0;
    } else if (!line.startsWith('#')) {
      const url = new URL(line, baseUrl).href;
      let byteRange = null;
      if (pendingByteRange) {
        const offset = pendingByteRange.offset == null
          ? (lastRangeEndByUrl.get(url) || 0)
          : pendingByteRange.offset;
        byteRange = { offset, length: pendingByteRange.length };
        lastRangeEndByUrl.set(url, offset + pendingByteRange.length);
      }
      segments.push({
        index: segmentIndex++,
        url,
        duration: currentDuration,
        key: keyInfo ? { ...keyInfo } : null,
        byteRange,
        discontinuity: pendingDiscontinuity
      });
      currentDuration = 0;
      pendingByteRange = null;
      pendingDiscontinuity = false;
    }
  }

  return { isMaster: false, segments, keyInfo, initSegment: initSegmentUrl, initSegmentByteRange, isVOD };
}

// 按用户偏好从 Master Playlist 变体中选择：highest / lowest / 具体高度（如 1080）
function pickVariantByPreference(variants, preference) {
  const list = (variants || []).slice().sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));
  if (!list.length) return null;
  const pref = String(preference || 'highest').toLowerCase();
  if (pref === 'highest' || pref === 'auto') return list[0];
  if (pref === 'lowest') return list[list.length - 1];
  const cap = parseInt(pref, 10);
  if (!cap) return list[0];
  const heightOf = (v) => {
    const m = String(v.resolution || '').match(/\d+x(\d+)/i);
    return m ? parseInt(m[1], 10) : 0;
  };
  // 选不超过上限的最高档；全都高于上限时退回最低档，避免无片可下
  const candidates = list.filter(v => { const h = heightOf(v); return h > 0 && h <= cap; });
  return candidates[0] || list[list.length - 1];
}

// Convert sequence number to 16-byte Uint8Array IV
function seqToIv(seq) {
  const iv = new Uint8Array(16);
  const view = new DataView(iv.buffer);
  view.setUint32(12, seq, false); // Big-endian
  return iv;
}

// Convert hex string to Uint8Array
function hexToBytes(hex) {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(clean.substr(i * 2, 2), 16);
  }
  return bytes;
}

// AES-128 Decryptor
async function decryptSegment(encryptedBuffer, rawKeyBuffer, iv) {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    rawKeyBuffer,
    { name: 'AES-CBC' },
    false,
    ['decrypt']
  );
  return await crypto.subtle.decrypt(
    { name: 'AES-CBC', iv },
    cryptoKey,
    encryptedBuffer
  );
}

// Main M3U8 Downloader Pipeline
async function startM3u8Download(mediaItem, options = {}) {
  const taskId = mediaItem.id;
  const abortController = new AbortController();
  activeTasks.set(taskId, abortController);

  const concurrency = options.concurrency || 6;
  const maxRetries = options.retries || 3;
  const rateLimitMs = Math.max(0, Number(options.rateLimit ?? 1000) || 0);
  const preferredQuality = options.preferredQuality || 'highest';
  const headers = mediaItem.headers || {};

  function sendProgress(data) {
    chrome.runtime.sendMessage({
      target: 'sidepanel',
      type: 'DOWNLOAD_PROGRESS',
      taskId,
      ...data
    }).catch(() => {});
  }

  try {
    sendProgress({ status: 'fetching_m3u8', message: '正在拉取与解析 M3U8 索引文件...', percent: 0 });

    // 0. 注入抓到的防盗链凭据（Referer/Cookie 无法由 fetch headers 设置，必须走 DNR）
    await installDnrHeaders(mediaItem, taskId);

    // 1. Fetch M3U8
    await rateGate(rateLimitMs, mediaItem.url);
    const m3u8Res = await fetchWithHeaders(mediaItem.url, headers, { signal: abortController.signal });
    const m3u8Text = await m3u8Res.text();
    let parsed = parseM3u8(m3u8Text, mediaItem.url);

    // If Master Playlist, pick by user preference (default highest)
    if (parsed.isMaster && parsed.variants && parsed.variants.length > 0) {
      const chosenVariant = pickVariantByPreference(parsed.variants, preferredQuality);
      sendProgress({ status: 'fetching_variant', message: `解析到多分辨率自适应流，选择画质: ${chosenVariant.resolution}...`, percent: 2 });
        await rateGate(rateLimitMs, chosenVariant.url);
        const subRes = await fetchWithHeaders(chosenVariant.url, headers, { signal: abortController.signal });
      const subText = await subRes.text();
      parsed = parseM3u8(subText, chosenVariant.url);
    }

    const segments = parsed.segments;
    if (!segments || segments.length === 0) {
      throw new Error('M3U8 未包含有效的切片列表');
    }
    // fMP4/CMAF：把 EXT-X-MAP 初始化段（仅 moov）插到最前，否则拼接结果没有索引、无法播放
    if (parsed.initSegment) {
      segments.unshift({ index: -1, url: parsed.initSegment, duration: 0, key: null, type: 'init', byteRange: parsed.initSegmentByteRange || null });
    }

    sendProgress({
      status: 'downloading',
      message: `开始多线程下载，共 ${segments.length} 个切片`,
      total: segments.length,
      downloaded: 0,
      percent: 5
    });

    // 2. Fetch Decryption Key if needed
    const keyCache = new Map();
    for (const seg of segments) {
      if (seg.key && seg.key.method === 'AES-128' && seg.key.uri) {
        if (!keyCache.has(seg.key.uri)) {
          sendProgress({ status: 'fetching_key', message: '检测到 AES-128 加密切片，正在使用防盗链鉴权拉取秘钥...' });
          await rateGate(rateLimitMs, seg.key.uri);
          const keyRes = await fetchWithHeaders(seg.key.uri, headers, { signal: abortController.signal });
          const keyBuf = await keyRes.arrayBuffer();
          keyCache.set(seg.key.uri, keyBuf);
        }
      }
    }

    // 3. Concurrently download TS slices
    const downloadedBuffers = new Array(segments.length);
    let completedCount = 0;
    let totalBytes = 0;
    const failedSegments = [];       // 记录重试耗尽仍失败的分片，缺片绝不能当成功
    const startTime = Date.now();

    async function downloadWorker(queue) {
      while (queue.length > 0) {
        if (abortController.signal.aborted) break;
        const index = queue.shift();
        const seg = segments[index];
        let attempt = 0;
        let success = false;

        while (attempt < maxRetries && !success && !abortController.signal.aborted) {
          attempt++;
          try {
            await rateGate(rateLimitMs, seg.url);
            const res = await fetchWithHeaders(seg.url, segmentRequestHeaders(headers, seg), { signal: abortController.signal });
            let buf = await res.arrayBuffer();
            if (!buf || buf.byteLength === 0) throw new Error('分片响应为空');
            if (seg.byteRange && buf.byteLength !== seg.byteRange.length) {
              throw new Error(`Range 响应长度不符（期望 ${seg.byteRange.length}，实际 ${buf.byteLength}）`);
            }

            // Decrypt if AES-128
            if (seg.key && seg.key.method === 'AES-128') {
              const rawKey = keyCache.get(seg.key.uri);
              if (rawKey) {
                const iv = seg.key.ivHex ? hexToBytes(seg.key.ivHex) : seqToIv(seg.index);
                buf = await decryptSegment(buf, rawKey, iv);
              }
            }

            // 立即转成 Blob：浏览器可把大对象落到磁盘/堆外，避免 GB 级视频把 JS 堆撑爆
            downloadedBuffers[index] = new Blob([buf]);
            totalBytes += buf.byteLength;
            completedCount++;
            success = true;

            const elapsedSec = (Date.now() - startTime) / 1000;
            const speedBytes = elapsedSec > 0 ? totalBytes / elapsedSec : 0;
            const speedMB = (speedBytes / (1024 * 1024)).toFixed(2);
            const percent = Math.min(95, Math.round(5 + (completedCount / segments.length) * 85));

            sendProgress({
              status: 'downloading',
              message: `已下载 ${completedCount}/${segments.length} 切片 (${speedMB} MB/s)`,
              total: segments.length,
              downloaded: completedCount,
              percent,
              speed: `${speedMB} MB/s`
            });
          } catch (err) {
            if (attempt >= maxRetries) {
              console.error(`切片 #${index} 下载失败超过重试上限:`, err);
              failedSegments.push({ index, error: (err && err.message) || String(err) });
            }
          }
        }
      }
    }

    // Run parallel workers
    const taskQueue = segments.map((_, i) => i);
    const workers = [];
    for (let w = 0; w < concurrency; w++) {
      workers.push(downloadWorker(taskQueue));
    }
    await Promise.all(workers);

    if (abortController.signal.aborted) {
      sendProgress({ status: 'aborted', message: '下载任务已取消' });
      return;
    }

    const failedCount = failedSegments.length;
    if (failedCount > 0) {
      sendProgress({
        status: 'partial',
        message: `警告：${failedCount}/${segments.length} 个切片重试后仍失败，将用其余 ${completedCount} 个切片生成不完整视频...`,
        failed: failedCount,
        total: segments.length,
        downloaded: completedCount
      });
    }

    // fMP4/CMAF 分片（.m4s、带时间段的 .mp4）本身已是 MP4 盒子，直接字节拼接即可；
    // 只有 MPEG-TS 才需要 mux.js 转封装 —— 把 m4s 硬灌进 mux.js 会产出 0 字节文件。
    const useFmp4 = isFmp4Segments(segments);
    sendProgress({
      status: 'transmuxing',
      message: useFmp4 ? '正在按 fMP4 规范拼接初始化段与全部分片...' : '正在无损转封装为标准 MP4 格式...',
      percent: 92
    });

    const mp4Blob = useFmp4
      ? await finalizeFmp4Segments(
          downloadedBuffers,
          failedCount === 0 ? (segments.reduce((sum, seg) => sum + (seg.duration || 0), 0) || undefined) : undefined
        )
      : await (async () => {
          const { blob: rawBlob, duration } = await transmuxToMp4(
            downloadedBuffers,
            failedCount === 0 ? (segments.reduce((sum, seg) => sum + (seg.duration || 0), 0) || undefined) : undefined
          );
          // 修补 mvhd/mdhd/tkhd 时长：mux.js 写的是 0xFFFFFFFF(未知)，播放器进度条会失控
          return new Blob([mp4Finalize(await rawBlob.arrayBuffer(), duration)], { type: 'video/mp4' });
        })();
    downloadedBuffers.length = 0; // release TS buffers promptly (large videos can hold GBs)

    // 5. Trigger download save
    sendProgress({ status: 'saving', message: '转封装完成，正在保存至浏览器下载...', percent: 99 });

    const safeName = (mediaItem.pageTitle || 'video')
      .replace(/[\\/:*?"<>|]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 60) || 'video';
    // 有缺片时文件名明确标注，避免用户把残缺文件当成完整下载
    const filename = failedCount > 0 ? `${safeName}.partial.mp4` : `${safeName}.mp4`;

    const blobUrl = URL.createObjectURL(mp4Blob);
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(blobUrl);
      a.remove();
    }, 60000);

    sendProgress({
      status: failedCount > 0 ? 'partial' : 'completed',
      message: failedCount > 0
        ? `下载完成但不完整：缺 ${failedCount} 个切片，已保存 ${filename} (${(mp4Blob.size / (1024 * 1024)).toFixed(2)} MB)`
        : `下载与转码完成：${filename} (${(mp4Blob.size / (1024 * 1024)).toFixed(2)} MB)`,
      percent: 100,
      filename,
      failed: failedCount
    });
  } catch (err) {
    console.error('[Offscreen Download Error]:', err);
    sendProgress({
      status: 'error',
      message: `下载失败: ${err.message || err}`,
      error: err.message
    });
  } finally {
    activeTasks.delete(taskId);
    await clearDnrHeaders(taskId);
  }
}
async function startMergeTsDownload(tsItems, options = {}, taskIdOverride) {
  const taskId = taskIdOverride || `merge_${Date.now()}`;
  const abortController = new AbortController();
  activeTasks.set(taskId, abortController);
  const concurrency = options.concurrency || 6;
  const maxRetries = options.retries || 3;
  const rateLimitMs = Math.max(0, Number(options.rateLimit ?? 1000) || 0);

  function sendProgress(data) {
    chrome.runtime.sendMessage({
      target: 'sidepanel',
      type: 'DOWNLOAD_PROGRESS',
      taskId,
      ...data
    }).catch(() => {});
  }

  try {
    // 分片组没有独立的播放列表条目，凭据挂在第一个分片上（同域同目录，作用域一致）。
    // 必须放在 try 内：安装失败要落到 catch 上报 error，而不是变成未处理的 Promise 拒绝。
    await installDnrHeaders((tsItems && tsItems[0]) || {}, taskId);

    sendProgress({
      status: 'downloading',
      message: `开始多线程拉取 ${tsItems.length} 个 TS 切片并准备合并...`,
      total: tsItems.length,
      downloaded: 0,
      percent: 5
    });

    const downloadedBuffers = new Array(tsItems.length);
    let completedCount = 0;
    let totalBytes = 0;
    const failedItems = [];
    const startTime = Date.now();
    const queue = tsItems.map((_, i) => i);

    async function worker() {
      while (queue.length > 0) {
        if (abortController.signal.aborted) break;
        const idx = queue.shift();
        const item = tsItems[idx];
        let attempt = 0;
        let success = false;

        while (attempt < maxRetries && !success && !abortController.signal.aborted) {
          attempt++;
          try {
            await rateGate(rateLimitMs, item.url);
            const res = await fetchWithHeaders(item.url, segmentRequestHeaders(item.headers || {}, item), { signal: abortController.signal });
            const buf = await res.arrayBuffer();
            if (!buf || buf.byteLength === 0) throw new Error('分片响应为空');
            if (item.byteRange && buf.byteLength !== item.byteRange.length) {
              throw new Error(`Range 响应长度不符（期望 ${item.byteRange.length}，实际 ${buf.byteLength}）`);
            }
            // 同上：分片以 Blob 保存，转封装时逐段读取，不再常驻 JS 堆
            downloadedBuffers[idx] = new Blob([buf]);
            totalBytes += buf.byteLength;
            completedCount++;
            success = true;

            const elapsedSec = (Date.now() - startTime) / 1000;
            const speedMB = elapsedSec > 0 ? (totalBytes / elapsedSec / (1024 * 1024)).toFixed(2) : '0';
            const percent = Math.min(92, Math.round(5 + (completedCount / tsItems.length) * 85));

            sendProgress({
              status: 'downloading',
              message: `已下载 ${completedCount}/${tsItems.length} 个切片 (${speedMB} MB/s)`,
              total: tsItems.length,
              downloaded: completedCount,
              percent,
              speed: `${speedMB} MB/s`
            });
          } catch (e) {
            if (attempt >= maxRetries) {
              console.error(`合并切片 #${idx} 下载失败超过重试上限:`, e);
              failedItems.push({ index: idx, error: (e && e.message) || String(e) });
            }
          }
        }
      }
    }

    const workers = [];
    for (let w = 0; w < concurrency; w++) workers.push(worker());
    await Promise.all(workers);

    if (abortController.signal.aborted) {
      sendProgress({ status: 'aborted', message: '切片合并任务已取消' });
      return;
    }

    const failedCount = failedItems.length;
    if (failedCount > 0) {
      sendProgress({
        status: 'partial',
        message: `警告：${failedCount}/${tsItems.length} 个切片重试后仍失败，将用其余 ${completedCount} 个切片生成不完整视频...`,
        failed: failedCount,
        total: tsItems.length,
        downloaded: completedCount
      });
    }

    // fMP4/CMAF 分片（.m4s、带时间段的 .mp4）本身已是 MP4 盒子，直接拼接即可；
    // 只有 MPEG-TS 才需要经 mux.js 转封装。走错分支会产出 0 字节/损坏文件。
    const useFmp4 = isFmp4Segments(tsItems);
    sendProgress({
      status: 'transmuxing',
      message: useFmp4
        ? '正在按 fMP4 规范拼接初始化段与全部分片...'
        : '正在将全部 TS 切片合并封装为单个 MP4 视频...',
      percent: 95
    });
    const mp4Blob = useFmp4
      ? await finalizeFmp4Segments(
          downloadedBuffers,
          failedCount === 0 ? (segments.reduce((sum, seg) => sum + (seg.duration || 0), 0) || undefined) : undefined
        )
      : await (async () => {
          const { blob: rawBlob, duration } = await transmuxToMp4(
            downloadedBuffers,
            failedCount === 0 ? (tsItems.reduce((sum, item) => sum + (item.duration || 0), 0) || undefined) : undefined
          );
          // 与单文件下载一致：补上 mvhd/mdhd/tkhd 的真实时长
          return new Blob([mp4Finalize(await rawBlob.arrayBuffer(), duration)], { type: 'video/mp4' });
        })();
    downloadedBuffers.length = 0; // release TS buffers promptly (large videos can hold GBs)
    const safeTitle = (tsItems[0]?.pageTitle || 'merged_video')
      .replace(/[\\/:*?"<>|]/g, '_')
      .slice(0, 50) || 'merged_video';
    const filename = failedCount > 0 ? `${safeTitle}.partial.mp4` : `${safeTitle}.mp4`;

    const blobUrl = URL.createObjectURL(mp4Blob);
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(blobUrl);
      a.remove();
    }, 60000);

    sendProgress({
      status: failedCount > 0 ? 'partial' : 'completed',
      message: failedCount > 0
        ? `合并完成但不完整：缺 ${failedCount} 个切片，已保存 ${filename} (${(mp4Blob.size / (1024 * 1024)).toFixed(2)} MB)`
        : `合并完成！已保存为单个完整文件：${filename} (${(mp4Blob.size / (1024 * 1024)).toFixed(2)} MB)`,
      percent: 100,
      filename,
      failed: failedCount
    });
  } catch (err) {
    sendProgress({
      status: 'error',
      message: `合并下载失败: ${err.message || err}`
    });
  } finally {
    activeTasks.delete(taskId);
    await clearDnrHeaders(taskId);
  }
}

// Transmux TS segment buffers into MP4 Blob
// 判断这批分片是不是 fMP4/CMAF（.m4s 或带时间段的 .mp4）。
// 这类分片本身就已经是 MP4 盒子（moof/mdat），不能再送进 mux.js —— 
// mux.js 只吃 MPEG-TS，硬灌进去会产出 0 字节或损坏的文件。
function isFmp4Segments(items) {
  if (!items || !items.length) return false;
  return items.every(it => {
    const p = (() => {
      try { return new URL(it.url).pathname.toLowerCase(); } catch (e) { return String(it.url || '').toLowerCase(); }
    })();
    if (it.type === 'm4s' || it.type === 'init') return true;
    return /\.m4s$/.test(p) || (/\.mp4$/.test(p) && /\/\d+\/\d+\//.test(p));
  });
}

// Transmux TS segment buffers into MP4 Blob
//
// 关键：mux.js 每调用一次 flush() 就会触发一次 'done'，而每次 done 只覆盖「本批 push 进去
// 的那一段」。旧实现用 `on('done')` 直接 resolve()，于是第一段一到就收工 —— 8 段视频只
// 产出第 1 段的 2 秒（实测 120 帧输入 → 30 帧输出，且与「只喂第 1 段」字节完全一致）。
// 因此必须等最后一段的 done 才结算。返回 { blob, duration }。
// TS 分片时长探测：mux.js 产出的 fMP4 会把 mvhd/mdhd/tkhd 的时长写成 0xFFFFFFFF
// （流式语义：总长未知），播放器进度条与 seek 会异常。分片本身自带 PTS，
// 这里扫描 188 字节 TS 包中的视频 PES PTS，得到「真实总时长」，用于事后修补。
const TS_PACKET_SIZE = 188;

function tsReadPts(buf, off) {
  const b = (i) => buf[off + i];
  const p32_30 = (b(0) >> 1) & 0x07;
  const p29_15 = ((b(1) << 7) | (b(2) >> 1)) & 0x7fff;
  const p14_0 = ((b(3) << 7) | (b(4) >> 1)) & 0x7fff;
  return (p32_30 * 2 ** 30) + (p29_15 * 2 ** 15) + p14_0;
}

async function tsProbeDuration(buffers) {
  const ptsList = [];
  for (const buf of buffers) {
    if (!buf) continue;
    // Blob 逐段读入，读完即释放；只保留 PTS 数字
    const b = buf instanceof Blob
      ? new Uint8Array(await buf.arrayBuffer())
      : (buf instanceof Uint8Array ? buf : new Uint8Array(buf));
    for (let p = 0; p + TS_PACKET_SIZE <= b.length; p += TS_PACKET_SIZE) {
      if (b[p] !== 0x47) continue;                              // sync byte
      if ((b[p + 1] & 0x40) === 0) continue;                    // 仅看 PES 起始包
      const pid = ((b[p + 1] & 0x1f) << 8) | b[p + 2];
      if (pid === 0x1fff) continue;                             // 空包
      const afc = (b[p + 3] >> 4) & 0x03;
      let off = p + 4;
      if (afc & 0x02) {
        if (off >= b.length) continue;
        off += 1 + b[off];                                      // 跳过 adaptation field
      }
      if (!(afc & 0x01)) continue;
      if (off + 9 > b.length) continue;
      if (b[off] !== 0x00 || b[off + 1] !== 0x00 || b[off + 2] !== 0x01) continue;   // PES 起始码
      const streamId = b[off + 3];
      if (streamId < 0xE0 || streamId > 0xEF) continue;         // 仅视频流
      const ptsDts = (b[off + 7] >> 6) & 0x03;
      if (ptsDts !== 0x02 && ptsDts !== 0x03) continue;
      ptsList.push(tsReadPts(b, off + 9));
    }
  }
  if (ptsList.length < 2) return null;
  ptsList.sort((a, b) => a - b);
  const uniq = [...new Set(ptsList)];
  const deltas = [];
  for (let i = 1; i < uniq.length; i++) deltas.push(uniq[i] - uniq[i - 1]);
  deltas.sort((a, b) => a - b);
  const frameDur = deltas.length ? deltas[Math.floor(deltas.length / 2)] : 3000;
  return (uniq[uniq.length - 1] - uniq[0] + frameDur) / 90000;   // 90kHz 时钟
}

// 把 mvhd / mdhd / tkhd 里的 0xFFFFFFFF(未知) 时长改成真实值。
// box 内偏移（相对 box 起点）：version/flags@8；v0 → timescale@20、duration@24；
// v1 → timescale@28、duration@32。tkhd 无 timescale，按 mvhd 的 90000 计。
// 注意：离屏文档没有 Node 的 Buffer，必须用 DataView（32 位为大端）。
function mp4PatchDurations(input, seconds) {
  if (!seconds || !isFinite(seconds) || seconds <= 0) return input;
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  // 调用方传入的是刚读出的成品 ArrayBuffer，直接原地修改，避免峰值内存再翻一倍
  const out = bytes;
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  const typeAt = (off) => String.fromCharCode(out[off + 4], out[off + 5], out[off + 6], out[off + 7]);

  function walk(off, end) {
    while (off < end - 8) {
      const size = view.getUint32(off, false);
      if (size < 8) break;
      const typ = typeAt(off);
      if (typ === 'mvhd' || typ === 'mdhd' || typ === 'tkhd') {
        const ver = out[off + 8];
        let ts = 90000, durOff;
        if (typ === 'mvhd' || typ === 'mdhd') {
          if (ver === 0) { ts = view.getUint32(off + 20, false); durOff = off + 24; }
          else { ts = view.getUint32(off + 28, false); durOff = off + 32; }
        } else {
          durOff = ver === 0 ? off + 28 : off + 32;
        }
        if (ts) {
          const dur = Math.round(seconds * ts);
          try {
            if (ver === 0) view.setUint32(durOff, dur >>> 0, false);
            else view.setBigUint64(durOff, BigInt(dur), false);
          } catch (e) {}
        }
      } else if (typ === 'mehd') {
        // mehd 在 mvex 里，timescale 与 mvhd 相同；不补的话播放器仍当总长未知
        const ver = out[off + 8];
        const dur = Math.round(seconds * 90000);
        try {
          if (ver === 0) view.setUint32(off + 12, dur >>> 0, false);
          else view.setBigUint64(off + 12, BigInt(dur), false);
        } catch (e) {}
      } else if (typ === 'moov' || typ === 'trak' || typ === 'mdia' || typ === 'mvex') {
        walk(off + 8, off + size);
      }
      off += size;
    }
  }
  walk(0, out.length);
  return out;
}

// 给碎片化 MP4 补 sidx 索引盒。
//
// mux.js / fMP4 拼接的产物是 ftyp+moov(空 stbl)+一串 moof/mdat，没有 sidx、
// 没有样本表。ffprobe 这类工具会全文件扫 moof 算时长，但 ExoPlayer(nps) 打开
// 本地文件时只看 moov/sidx：没有 sidx 就不知道总时长和 seek 映射，只能边播
// 边估，表现为进度条总长滑动时才变、无法预知。这里按每个 moof 生成一条
// sidx reference（字节范围 + 时长），插到 moov 之后，播放器开局就拿到完整
// 时长与精确 seek 表。
function mp4BuildSidx(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const typeAt = (off) => String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
  const boxSize = (off) => {
    const s = view.getUint32(off, false);
    return s === 1 ? Number(view.getBigUint64(off + 8, false)) : s;
  };
  const children = (off, end) => {
    const out = [];
    let p = off;
    while (p + 8 <= end) {
      const size = boxSize(p);
      if (size < 8 || p + size > end + 8) break;
      out.push({ off: p, size, typ: typeAt(p) });
      p += size;
    }
    return out;
  };

  const top = children(0, bytes.length);
  const moov = top.find(b => b.typ === 'moov');
  const moofs = top.filter(b => b.typ === 'moof');
  if (!moov || !moofs.length) return null;
  if (top.some(b => b.typ === 'sidx')) return null; // 已有索引，不重复加

  // 找视频轨：trackId + mdhd timescale；trex 默认样本时长兜底
  let trackId = 1, timescale = 90000;
  const trexDefaults = {};
  const trackTimescales = {};
  for (const b of children(moov.off + 8, moov.off + moov.size)) {
    if (b.typ === 'mvex') {
      for (const x of children(b.off + 8, b.off + b.size)) {
        if (x.typ === 'trex') {
          trexDefaults[view.getUint32(x.off + 12, false)] = view.getUint32(x.off + 20, false);
        }
      }
    }
    if (b.typ !== 'trak') continue;
    let id = null, ts = null, isVideo = false;
    for (const c of children(b.off + 8, b.off + b.size)) {
      if (c.typ === 'tkhd') {
        id = view.getUint32(c.off + (bytes[c.off + 8] === 0 ? 20 : 28), false);
      }
      if (c.typ === 'mdia') {
        for (const d of children(c.off + 8, c.off + c.size)) {
          if (d.typ === 'mdhd') {
            ts = view.getUint32(d.off + (bytes[d.off + 8] === 0 ? 20 : 28), false);
          }
          if (d.typ === 'hdlr') {
            isVideo = String.fromCharCode(bytes[d.off + 16], bytes[d.off + 17], bytes[d.off + 18], bytes[d.off + 19]) === 'vide';
          }
        }
      }
    }
    if (id != null && ts) trackTimescales[id] = ts;
    if (isVideo && id != null) { trackId = id; if (ts) timescale = ts; }
  }

  // 每个 moof 一条 reference：时长取该 moof 内视频轨 trun 样本时长之和，
  // 纯音频 moof 用其时长按 timescale 比例换算。
  const refs = [];
  let earliest = null;
  for (let i = 0; i < moofs.length; i++) {
    const moof = moofs[i];
    const refSize = (i + 1 < moofs.length ? moofs[i + 1].off : bytes.length) - moof.off;
    let videoDur = 0, otherDur = 0, startTime = null;
    for (const traf of children(moof.off + 8, moof.off + moof.size)) {
      if (traf.typ !== 'traf') continue;
      let tid = null, tfdt = null, defaultDur = 0, dur = 0;
      for (const c of children(traf.off + 8, traf.off + traf.size)) {
        const flags = (bytes[c.off + 9] << 16) | (bytes[c.off + 10] << 8) | bytes[c.off + 11];
        if (c.typ === 'tfhd') {
          tid = view.getUint32(c.off + 12, false);
          let p = c.off + 16;
          if (flags & 0x000001) p += 8;            // base-data-offset
          if (flags & 0x000002) p += 4;            // sample-description-index
          if (flags & 0x000008) { defaultDur = view.getUint32(p, false); p += 4; }
        } else if (c.typ === 'tfdt') {
          tfdt = bytes[c.off + 8] === 1
            ? Number(view.getBigUint64(c.off + 12, false))
            : view.getUint32(c.off + 12, false);
        } else if (c.typ === 'trun') {
          const count = view.getUint32(c.off + 12, false);
          let p = c.off + 16;
          if (flags & 0x000001) p += 4;            // data-offset
          if (flags & 0x000004) p += 4;            // first-sample-flags
          const hasDur = !!(flags & 0x000100);
          const hasSize = !!(flags & 0x000200);
          const hasFlags = !!(flags & 0x000400);
          const hasCto = !!(flags & 0x000800);
          const stride = (hasDur ? 4 : 0) + (hasSize ? 4 : 0) + (hasFlags ? 4 : 0) + (hasCto ? 4 : 0);
          for (let s = 0; s < count; s++) {
            dur += hasDur ? view.getUint32(p + s * stride, false) : (defaultDur || trexDefaults[tid] || 0);
          }
        }
      }
      if (tid === trackId) {
        videoDur += dur;
        if (tfdt != null) startTime = tfdt;
        if (earliest == null && tfdt != null) earliest = tfdt;
      } else if (dur > 0) {
        if (tfdt != null && startTime == null) {
          startTime = tfdt * timescale / (trackTimescales[tid] || timescale);
        }
        // 音频轨 timescale 与视频不同（如 44100 vs 90000），先换算再累加，
        // 否则 sidx 总时长会把音频时长按视频时钟放大。
        otherDur += dur * timescale / (trackTimescales[tid] || timescale);
      }
    }
    const subDur = videoDur > 0 ? videoDur : Math.round(otherDur);
    refs.push({
      size: refSize,
      dur: Math.max(1, subDur),
      start: startTime == null ? null : startTime,
      hasVideo: videoDur > 0,
    });
  }
  if (!refs.length || refs.some(r => r.size <= 0)) return null;

  // mux.js 把音/视频拆成独立 moof 交错排列，两者是并行时间线而非先后片段；
  // sidx 的 reference 是顺序推进的，必须把同一时间窗的音+视频 moof 合并成
  // 一条 reference，否则总时长翻倍。按起始时间是否落在当前组时间窗内合并。
  const grouped = [];
  for (const r of refs) {
    const cur = grouped[grouped.length - 1];
    const rStart = r.start == null ? (cur ? cur.start + cur.dur : 0) : r.start;
    if (cur && (!cur.hasVideo || rStart < cur.start + cur.dur - timescale * 0.1)) {
      cur.size += r.size;
      cur.dur = Math.max(cur.dur, rStart - cur.start + r.dur);
      cur.hasVideo = cur.hasVideo || r.hasVideo;
    } else {
      grouped.push({ size: r.size, dur: r.dur, start: rStart, hasVideo: r.hasVideo });
    }
  }
  refs.length = 0;
  refs.push(...grouped);

  const ept = earliest || 0;
  const version = ept > 0xFFFFFFFF ? 1 : 0;
  const headerSize = version === 1 ? 40 : 32; // 含 size/type 与 reserved/count
  const sidxSize = headerSize + refs.length * 12;
  const sidx = new Uint8Array(sidxSize);
  const sv = new DataView(sidx.buffer);
  sv.setUint32(0, sidxSize, false);
  sidx.set([0x73, 0x69, 0x64, 0x78], 4); // 'sidx'
  sidx[8] = version;
  sv.setUint32(12, trackId, false);
  sv.setUint32(16, timescale, false);
  if (version === 1) {
    sv.setBigUint64(20, BigInt(ept), false);
    sv.setBigUint64(28, 0n, false); // first_offset: sidx 紧贴第一个 moof
  } else {
    sv.setUint32(20, ept >>> 0, false);
    sv.setUint32(24, 0, false);
  }
  let p = headerSize - 4;
  sv.setUint16(p, 0, false);                 // reserved
  sv.setUint16(p + 2, refs.length, false);   // reference_count
  p += 4;
  for (const r of refs) {
    sv.setUint32(p, r.size >>> 0, false);            // reference_type=0 + referenced_size
    sv.setUint32(p + 4, r.dur >>> 0, false);         // subsegment_duration
    sv.setUint32(p + 8, 0x90000000, false);          // starts_with_SAP=1, SAP_type=1, delta=0
    p += 12;
  }
  const insertAt = moov.off + moov.size;
  const out = new Uint8Array(bytes.length + sidxSize);
  out.set(bytes.subarray(0, insertAt), 0);
  out.set(sidx, insertAt);
  out.set(bytes.subarray(insertAt), insertAt + sidxSize);
  // sidx 总时长（秒）：成品里所有时长字段必须与它一致，见 mp4Finalize。
  const totalSeconds = refs.reduce((sum, r) => sum + r.dur, 0) / timescale;
  return { bytes: out, totalSeconds };
}

// 成品收尾：补 sidx 索引 + 补时长（mvhd/mdhd/tkhd/mehd）。
// 时长必须以 sidx 实测总长为准，不能用 EXTINF 总和：两者常差几秒，
// ExoPlayer 开局先读 mvhd/mehd、解析到 sidx 后又换成 sidx 总长，
// 表现为拖进度条时总时长飘动。EXTINF 只在 sidx 生成失败时兜底。
function mp4Finalize(input, seconds) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  try {
    const built = mp4BuildSidx(bytes);
    if (built) return mp4PatchDurations(built.bytes, built.totalSeconds);
  } catch (e) {
    // 索引失败不毁文件，退回无 sidx 版本
  }
  return mp4PatchDurations(bytes, seconds);
}

async function transmuxToMp4(tsBuffers, knownDuration) {
  const usable = (tsBuffers || []).filter(b => b && (b.size != null ? b.size : b.byteLength) > 0);
  if (usable.length === 0) throw new Error('没有可转封装的 TS 分片数据');
  const duration = knownDuration || await tsProbeDuration(usable);

  if (typeof muxjs === 'undefined' || !muxjs.mp4 || !muxjs.mp4.Transmuxer) {
    // Fallback if muxjs is unavailable: concatenate raw buffers
    return { blob: new Blob(usable, { type: 'video/mp2t' }), duration };
  }

  return new Promise((resolve, reject) => {
    try {

      // keepOriginalTimestamps 必须关掉：开启时 mux.js 会把各分片原始 PTS 原样搬进 mp4，
      // 若首片 PTS 不从 0 开始（实测素材从 1.423s 开始），产物开头会留一段空档，
      // 表现为「时长比实际长 1.4 秒、开头黑屏」。关掉后时间轴从 0 重新对齐。
      const transmuxer = new muxjs.mp4.Transmuxer({ keepOriginalTimestamps: false });
      const mp4Segments = [];
      let initSegment = null;
      let doneCount = 0;
      let settled = false;

      const settle = () => {
        if (settled) return;
        settled = true;
        const parts = [];
        if (initSegment) parts.push(initSegment);
        parts.push(...mp4Segments);
        // 用分片 PTS 推出的真实时长为 mvhd/mdhd/tkhd 补上时长（mux.js 写的是"未知"）
        const blob = new Blob(parts, { type: 'video/mp4' });
        resolve({ blob, duration });
      };

      transmuxer.on('data', (segment) => {
        if (!initSegment && segment.initSegment) {
          initSegment = segment.initSegment;   // moov：只取第一份
        }
        if (segment.data) {
          mp4Segments.push(new Uint8Array(segment.data));
        }
      });

      transmuxer.on('done', () => {
        doneCount += 1;
        // 每 flush 一次就触发一次 done，必须等最后一段才结算
        if (doneCount >= usable.length) settle();
      });

      // Feed segments in sequence：逐段从 Blob 读取并 push + flush。
      // 任何时刻 JS 堆里最多只有一个 TS 分片，避免 GB 级视频峰值内存。
      (async () => {
        for (const buf of usable) {
          const bytes = buf instanceof Blob ? new Uint8Array(await buf.arrayBuffer()) : new Uint8Array(buf);
          transmuxer.push(bytes);
          transmuxer.flush();
        }
      })().then(() => {
        // 兜底：若 mux.js 少发了 done，等一小段空闲时间后按已收集到的内容结算，
        // 避免下载任务永远卡在「转封装中」。已正常 done 的情况下 settle 幂等。
        setTimeout(settle, 1500);
      }).catch(reject);
    } catch (e) {
      reject(e);
    }
  });
}

// fMP4/CMAF 分片拼接：初始化段（moov）+ 各分片（moof+mdat）按顺序直接字节拼接，
// 产出的就是标准 fMP4 文件，无需也绝不能经过 mux.js 转封装。
function concatFmp4Segments(buffers) {
  const parts = buffers.filter(b => b && (b.size != null ? b.size : b.byteLength) > 0);
  if (!parts.length) throw new Error('没有可拼接的分片数据');
  // parts 都是 Blob 时直接组合，不把全部字节复制进一块新的 ArrayBuffer
  return new Blob(parts, { type: 'video/mp4' });
}

// fMP4 拼接成品同样要补时长与 sidx：初始化段 moov 的时长通常是 0，
// 不补的话 ExoPlayer 拿不到总时长，进度条边播边变。
async function finalizeFmp4Segments(buffers, seconds) {
  const blob = concatFmp4Segments(buffers);
  try {
    return new Blob([mp4Finalize(await blob.arrayBuffer(), seconds)], { type: 'video/mp4' });
  } catch (e) {
    return blob;
  }
}

// Message Listener from Background
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.target !== 'offscreen') return false;

  if (message.type === 'START_M3U8_DOWNLOAD') {
    const taskId = (message.mediaItem && message.mediaItem.id) || `task_${Date.now()}`;
    startM3u8Download(message.mediaItem, message.options);
    sendResponse({ ok: true, taskId });
    return false;
  }

  if (message.type === 'START_MERGE_TS_DOWNLOAD') {
    // 优先使用后台派发的 taskId，保证侧边栏持有的 id 与登记在 activeTasks 中的完全一致
    const taskId = message.taskId || `merge_${Date.now()}`;
    startMergeTsDownload(message.items, message.options, taskId);
    sendResponse({ ok: true, taskId });
    return false;
  }

  if (message.type === 'CANCEL_DOWNLOAD') {
    const controller = activeTasks.get(message.taskId);
    if (controller) {
      controller.abort();
      sendResponse({ ok: true, aborted: true });
    } else {
      // 只取消指定任务：旧实现找不到 taskId 时会 abort 全部任务，
      // 侧边栏对已结束任务的延迟取消会误杀其它正在下载的任务。
      sendResponse({ ok: false, aborted: false, notFound: true, taskId: message.taskId });
    }
    return false;
  }

  return false;
});
