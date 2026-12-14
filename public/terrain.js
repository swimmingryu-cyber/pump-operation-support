const terrain = (() => {
  const $ = id => document.getElementById(id);
  const dialog = $('location-picker');
  const map = $('terrain-map');
  const tiles = $('terrain-tiles');
  const cacheName = 'pump-terrain-v1';
  const manifestUrl = new URL('./offline-terrain-index', location.href).href;
  const defaultCenter = { lat: 36.470207, lon: 136.601352, name: '石川県白山市明島町' };
  const elevationZoom = 14;
  const minimumZoom = 10;
  const maximumZoom = 15;
  const tileSize = 256;
  let center, zoom, selection, elevationGeneration = 0;
  let drag, downloadPlan, downloadAbort, savedCoverage = [];
  let deletingMaps = false;
  const status = message => { $('terrain-status').textContent = message; };
  const downloadStatus = message => { $('download-status').textContent = message; };

  function projected(point, z) {
    const world = tileSize * 2 ** z;
    const lat = Math.max(-85.05, Math.min(85.05, point.lat)) * Math.PI / 180;
    return {
      x: (point.lon + 180) / 360 * world,
      y: (1 - Math.asinh(Math.tan(lat)) / Math.PI) / 2 * world
    };
  }

  function unproject(x, y, z) {
    const world = tileSize * 2 ** z;
    return {
      lat: Math.atan(Math.sinh(Math.PI * (1 - 2 * Math.max(0, Math.min(y, world - 1)) / world))) * 180 / Math.PI,
      lon: ((x % world + world) % world) / world * 360 - 180
    };
  }

  function tileUrl(z, x, y, elevation = false) {
    return 'https://cyberjapandata.gsi.go.jp/xyz/' + (elevation ? 'dem_png' : 'std') + '/' + z + '/' + x + '/' + y + '.png';
  }

  const cache = () => caches.open(cacheName);
  async function cachedResponse(url) {
    if (!('caches' in window)) return null;
    try { return await (await cache()).match(url); } catch { return null; }
  }

  async function responseFor(url, signal) {
    const saved = await cachedResponse(url);
    if (saved) return saved;
    const response = await fetch(url, { signal: signal ?? AbortSignal.timeout(8500) });
    if (!response.ok) throw new Error('Tile unavailable');
    return response;
  }

  function tileBounds(z) {
    const { x, y } = projected(center, z);
    return {
      left: x - map.clientWidth / 2, top: y - map.clientHeight / 2,
      right: x + map.clientWidth / 2, bottom: y + map.clientHeight / 2
    };
  }

  function eachTile(bounds, z, visit) {
    const limit = 2 ** z;
    for (let x = Math.max(0, Math.floor(bounds.left / tileSize)); x <= Math.min(limit - 1, Math.floor(bounds.right / tileSize)); x++) {
      for (let y = Math.max(0, Math.floor(bounds.top / tileSize)); y <= Math.min(limit - 1, Math.floor(bounds.bottom / tileSize)); y++) visit(x, y);
    }
  }

  const visibleTiles = new Map();
  const pointers = new Map();
  let pinchDistance = null;
  function pointerDistance() {
    const [a, b] = pointers.values();
    return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
  }
  function updateMapStatus() {
    const images = [...visibleTiles.values()];
    const failed = images.filter(image => image.dataset.state === 'failed').length;
    $('map-load-status').textContent = failed === 0 ? ''
      : failed === images.length ? '地図を読み込めません。通信または保存範囲を確認してください。'
      : '一部の地図を読み込めません。';
  }

  async function loadMapImage(image, url) {
    const saved = await cachedResponse(url);
    const objectUrl = saved ? URL.createObjectURL(await saved.blob()) : null;
    if (!image.isConnected) {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      return;
    }
    image.onload = () => {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      image.dataset.state = 'loaded';
      updateMapStatus();
    };
    image.onerror = () => {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      if (image.getAttribute('src') === objectUrl) {
        image.src = url;
        return;
      }
      image.dataset.state = 'failed';
      updateMapStatus();
    };
    image.src = objectUrl ?? url;
  }

  function draw() {
    if (!dialog.open) return;
    const bounds = tileBounds(zoom);
    const visible = new Set();
    eachTile(bounds, zoom, (x, y) => {
      const url = tileUrl(zoom, x, y);
      visible.add(url);
      let image = visibleTiles.get(url);
      if (!image) {
        image = document.createElement('img');
        image.alt = '';
        visibleTiles.set(url, image);
        tiles.append(image);
        loadMapImage(image, url).catch(() => {
          image.dataset.state = 'failed';
          updateMapStatus();
        });
      }
      image.classList.toggle('offline-tile', savedCoverage.includes(url));
      image.style.left = (x * tileSize - bounds.left) + 'px';
      image.style.top = (y * tileSize - bounds.top) + 'px';
    });
    for (const [url, image] of visibleTiles) {
      if (!visible.has(url)) {
        image.remove();
        visibleTiles.delete(url);
      }
    }
    const { x, y } = projected(center, elevationZoom);
    updateMapStatus();
    const covered = savedCoverage.includes(tileUrl(elevationZoom, Math.floor(x / tileSize), Math.floor(y / tileSize), true));
    $('terrain-crosshair').textContent = covered ? '⊕' : '＋';
    $('terrain-coverage').textContent = covered ? '中心地点：保存範囲内' : '中心地点：保存範囲外';
  }

  async function elevationAt(point) {
    const { x, y } = projected(point, elevationZoom);
    const response = await responseFor(tileUrl(elevationZoom, Math.floor(x / tileSize), Math.floor(y / tileSize), true));
    const bitmap = await createImageBitmap(await response.blob(), { colorSpaceConversion: 'none' });
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const context = canvas.getContext('2d');
    try {
      context.drawImage(bitmap, Math.floor(x) % tileSize, Math.floor(y) % tileSize, 1, 1, 0, 0, 1, 1);
      const [red, green, blue] = context.getImageData(0, 0, 1, 1).data;
      const code = red * 65536 + green * 256 + blue;
      if (code === 8388608) return null;
      return Math.round((code < 8388608 ? code : code - 16777216) / 100);
    } finally {
      bitmap.close();
    }
  }

  async function refreshPoint() {
    const generation = ++elevationGeneration;
    const field = $('point-elevation');
    field.value = Number.isFinite(center.elevation) ? center.elevation : '';
    field.disabled = true;
    const label = center.name || center.lat.toFixed(4) + ', ' + center.lon.toFixed(4);
    status(label + '　標高を確認中');
    try {
      const elevation = await elevationAt(center);
      if (generation !== elevationGeneration || !dialog.open) return;
      if (elevation !== null) field.value = elevation;
    } catch {
      // Keep a previously confirmed or manually entered elevation for this exact point.
    }
    if (generation !== elevationGeneration || !dialog.open) return;
    field.disabled = false;
    status(label + (field.value === '' ? '　標高データなし。手入力できます。' : '　標高 ' + field.value + ' m'));
  }

  function moveTo(point) {
    center = point;
    invalidateDownload();
    draw();
    refreshPoint();
  }

  function changeZoom(delta) {
    zoom = Math.max(minimumZoom, Math.min(maximumZoom, zoom + delta));
    invalidateDownload();
    draw();
  }

  $('zoom-in').onclick = () => changeZoom(1);
  $('zoom-out').onclick = () => changeZoom(-1);
  map.onpointerdown = event => {
    if (event.button !== 0 || pointers.size >= 2) return;
    pointers.set(event.pointerId, event);
    map.setPointerCapture(event.pointerId);
    if (pointers.size === 2) {
      pinchDistance = Math.max(1, pointerDistance());
      if (drag?.moved) refreshPoint();
      drag = null;
      return;
    }
    const position = projected(center, zoom);
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, position, moved: false };
  };
  map.onpointermove = event => {
    if (!pointers.has(event.pointerId)) return;
    pointers.set(event.pointerId, event);
    if (pointers.size === 2 && pinchDistance !== null) {
      const distance = pointerDistance();
      const ratio = distance / pinchDistance;
      if (ratio > 1.45 || ratio < 0.69) {
        changeZoom(ratio > 1 ? 1 : -1);
        pinchDistance = Math.max(1, distance);
      }
      return;
    }
    if (!drag || event.pointerId !== drag.id) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 5) return;
    if (!drag.moved) {
      ++elevationGeneration;
      $('point-elevation').value = '';
    }
    drag.moved = true;
    center = unproject(drag.position.x - dx, drag.position.y - dy, zoom);
    invalidateDownload();
    draw();
  };
  function finishDrag(event) {
    pointers.delete(event.pointerId);
    pinchDistance = null;
    if (!drag || event.pointerId !== drag.id) return;
    const moved = drag.moved;
    drag = null;
    if (moved || event.type === 'pointercancel') {
      if (moved) refreshPoint();
      return;
    }
    const rect = map.getBoundingClientRect();
    const bounds = tileBounds(zoom);
    moveTo(unproject(bounds.left + event.clientX - rect.left, bounds.top + event.clientY - rect.top, zoom));
  }
  map.onpointerup = map.onpointercancel = finishDrag;
  new ResizeObserver(draw).observe(map);

  const prefecture = $('map-prefecture');
  const municipality = $('map-municipality');
  for (const name of Object.keys(municipalitiesByPrefecture)) prefecture.add(new Option(name, name));
  function listMunicipalities() {
    municipality.replaceChildren(new Option('市区町村を選択', ''));
    for (const [index, [name]] of municipalitiesByPrefecture[prefecture.value].entries()) {
      municipality.add(new Option(name, String(index)));
    }
  }
  prefecture.onchange = listMunicipalities;
  municipality.onchange = () => {
    if (!municipality.value) return;
    const [name, lat, lon] = municipalitiesByPrefecture[prefecture.value][Number(municipality.value)];
    zoom = 13;
    moveTo({ lat, lon, name: prefecture.value + name });
  };

  // Approximate settlement and river corridors. Final water-source coverage requires field review.
  const corridors = [
    [[36.47,136.63],[36.43,136.62],[36.40,136.59],[36.36,136.59],[36.32,136.61],[36.27,136.63],[36.22,136.64],[36.17,136.63],[36.14,136.64],[36.114,136.701]],
    [[36.40,136.59],[36.38,136.64],[36.36,136.68],[36.34,136.72],[36.32,136.76],[36.29,136.79],[36.27,136.81]],
    [[36.40,136.59],[36.38,136.56],[36.33,136.55],[36.29,136.57],[36.25,136.60]],
    [[36.32,136.61],[36.33,136.66],[36.32,136.70],[36.31,136.74]]
  ];

  function urlsForDownload() {
    const urls = new Set();
    const viewport = $('offline-area').value === 'viewport';
    const viewportBounds = viewport ? tileBounds(zoom) : null;
    if (viewport && zoom < 12) return [];
    for (let z = minimumZoom; z <= maximumZoom; z++) {
      const add = (x, y) => {
        urls.add(tileUrl(z, x, y));
        if (z === elevationZoom) urls.add(tileUrl(z, x, y, true));
      };
      if (viewport) {
        const scale = 2 ** (z - zoom);
        eachTile(Object.fromEntries(Object.entries(viewportBounds).map(([edge, value]) => [edge, value * scale])), z, add);
        continue;
      }
      const buffer = 850 / (Math.cos(36.3 * Math.PI / 180) * 40075017 / (tileSize * 2 ** z));
      for (const corridor of corridors) {
        for (let i = 1; i < corridor.length; i++) {
          const [lat, lon] = corridor[i - 1];
          const [endLat, endLon] = corridor[i];
          const steps = Math.ceil(Math.hypot(endLat - lat, endLon - lon) / 0.003);
          for (let j = 0; j <= steps; j++) {
            const { x, y } = projected({ lat: lat + (endLat - lat) * j / steps, lon: lon + (endLon - lon) * j / steps }, z);
            eachTile({ left: x - buffer, right: x + buffer, top: y - buffer, bottom: y + buffer }, z, add);
          }
        }
      }
    }
    return [...urls];
  }

  function invalidateDownload() {
    downloadPlan = null;
    $('start-download').hidden = true;
  }

  async function readCoverage(offlineCache = null) {
    const entries = await (offlineCache ?? await cache()).keys();
    return entries.map(entry => entry.url).filter(url =>
      url.startsWith('https://cyberjapandata.gsi.go.jp/xyz/'));
  }

  function setOfflineBusy(busy) {
    $('check-download').disabled = $('offline-area').disabled = busy;
    $('delete-map-range').disabled = $('delete-all-maps').disabled =
      busy || !('caches' in window);
  }

  function withOfflineWrite(operation) {
    return navigator.locks
      ? navigator.locks.request(cacheName, { ifAvailable: true }, lock => {
        if (!lock) throw new Error('Offline map is busy');
        return operation();
      })
      : operation();
  }

  async function deleteMaps(all) {
    if (downloadAbort || deletingMaps || !('caches' in window)) return;
    const range = all ? null : new Set(urlsForDownload());
    if (range?.size === 0) {
      downloadStatus('表示中の範囲を削除するには、地図を拡大してください。');
      return;
    }
    deletingMaps = true;
    setOfflineBusy(true);
    try {
      await withOfflineWrite(async () => {
        const offlineCache = await cache();
        const stored = await readCoverage(offlineCache);
        const matches = all ? stored : stored.filter(url => range.has(url));
        if (!matches.length) {
          downloadStatus('対象範囲に保存済みの地図・標高データはありません。');
          return;
        }
        const target = all ? 'すべての保存地図・標高データ' : '選択範囲の保存地図・標高データ';
        if (!confirm(target + '（' + matches.length + ' 件）をこの端末から削除しますか？')) return;
        invalidateDownload();
        let removed = 0;
        try {
          for (const url of matches) {
            if (await offlineCache.delete(url)) removed++;
          }
        } finally {
          savedCoverage = await readCoverage(offlineCache);
          await offlineCache.delete(manifestUrl);
          for (const image of visibleTiles.values()) image.remove();
          visibleTiles.clear();
          draw();
          refreshPoint();
        }
        downloadStatus(removed + ' 件を削除しました。保存済み ' + savedCoverage.length + ' 件。');
      });
    } catch {
      downloadStatus('地図を削除できませんでした。一部だけ削除された場合があります。');
    } finally {
      deletingMaps = false;
      setOfflineBusy(Boolean(downloadAbort));
    }
  }

  $('delete-map-range').onclick = () => deleteMaps(false);
  $('delete-all-maps').onclick = () => deleteMaps(true);

  $('offline-area').onchange = invalidateDownload;
  $('check-download').onclick = async () => {
    if (!('caches' in window) || !('serviceWorker' in navigator)) {
      downloadStatus('このブラウザーでは圏外用の保存を利用できません。');
      return;
    }
    const urls = urlsForDownload();
    if (!urls.length) {
      downloadStatus('表示中の範囲を保存するには、地図を拡大してください。');
      return;
    }
    // Planning estimate uses a per-tile allowance. Actual transferred bytes are shown after saving.
    const megabytes = Math.ceil(urls.length * 85000 / 1000000);
    downloadPlan = { urls };
    $('start-download').hidden = false;
    downloadStatus('必要な端末空き容量の目安：約 ' + megabytes + ' MB（地図・標高 ' + urls.length + ' 件）。実際の容量は画像の内容で変わります。');
  };

  $('cancel-download').onclick = () => downloadAbort?.abort();
  $('start-download').onclick = async () => {
    if (!downloadPlan || downloadAbort || deletingMaps) return;
    const urls = [...downloadPlan.urls];
    const total = urls.length;
    const controller = new AbortController();
    downloadAbort = controller;
    setOfflineBusy(true);
    $('start-download').hidden = true;
    $('cancel-download').hidden = false;
    let completed = 0, bytes = 0;
    try {
      await withOfflineWrite(async () => {
        const offlineCache = await cache();
        const ready = await Promise.race([
          navigator.serviceWorker.ready,
          new Promise((_, reject) => setTimeout(() => reject(new Error('Offline app not ready')), 9000))
        ]);
        if (!ready.active) throw new Error('Offline app not ready');
        const saveNext = async () => {
          while (!controller.signal.aborted) {
            const url = urls.pop();
            if (!url) return;
            const response = await responseFor(url, AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]));
            const blob = await response.blob();
            controller.signal.throwIfAborted();
            await offlineCache.put(url, new Response(blob, { headers: { 'Content-Type': 'image/png' } }));
            completed++;
            bytes += blob.size;
            downloadStatus('保存中：' + completed + ' 件／' + total + ' 件');
          }
        };
        const jobs = Array.from({ length: 4 }, () => saveNext().catch(error => {
          controller.abort(error);
          throw error;
        }));
        const outcomes = await Promise.allSettled(jobs);
        if (outcomes.some(result => result.status === 'rejected') || controller.signal.aborted) throw new Error('Incomplete');
        savedCoverage = await readCoverage(offlineCache);
        await offlineCache.delete(manifestUrl);
        downloadStatus('保存済み：地図・標高 ' + completed + ' 件（約 ' + (bytes / 1000000).toFixed(1) + ' MB）。機内モードで開き直して確認できます。');
        draw();
      });
    } catch {
      downloadStatus('保存は完了していません（' + completed + ' 件取得）。通信・空き容量・対応範囲を確認し、再試行してください。');
    } finally {
      downloadAbort = null;
      downloadPlan = null;
      setOfflineBusy(deletingMaps);
      $('cancel-download').hidden = true;
    }
  };

  function open(point, callback) {
    if (dialog.open) return;
    center = { ...(point ?? defaultCenter) };
    zoom = 13;
    selection = callback;
    $('download-controls').hidden = Boolean(callback);
    $('use-location').hidden = !callback;
    prefecture.value = '石川県';
    listMunicipalities();
    setOfflineBusy(Boolean(downloadAbort) || deletingMaps);
    invalidateDownload();
    if (!deletingMaps && !downloadAbort) downloadStatus('');
    for (const [url, image] of visibleTiles) {
      if (image.dataset.state !== 'failed') continue;
      image.remove();
      visibleTiles.delete(url);
    }
    dialog.showModal();
    draw();
    refreshPoint();
    if ('caches' in window) readCoverage().then(coverage => {
      savedCoverage = coverage;
      if (coverage.length && !callback && !$('download-status').textContent) downloadStatus('保存済み：' + coverage.length + ' 件。');
      draw();
    }).catch(() => {});
  }

  $('close-location').onclick = () => dialog.close();
  dialog.addEventListener('close', () => {
    ++elevationGeneration;
    pointers.clear();
    pinchDistance = null;
    drag = null;
    downloadAbort?.abort();
  });
  $('use-location').onclick = () => {
    const field = $('point-elevation');
    const elevation = field.disabled || field.value === '' ? null : field.valueAsNumber;
    if (!field.disabled && !field.reportValidity()) return;
    selection({ ...center, elevation });
    dialog.close();
  };

  async function localPressure(point, signal) {
    const params = new URLSearchParams({
      latitude: point.lat.toFixed(5), longitude: point.lon.toFixed(5), current: 'surface_pressure', timeformat: 'unixtime'
    });
    if (Number.isFinite(point.elevation)) params.set('elevation', String(point.elevation));
    try {
      const response = await fetch('https://api.open-meteo.com/v1/forecast?' + params,
        { signal: AbortSignal.any([signal, AbortSignal.timeout(6500)]) });
      if (!response.ok) throw new Error('Pressure unavailable');
      const { current } = await response.json();
      if (Number.isFinite(current?.surface_pressure) && current.surface_pressure > 0
          && Number.isFinite(current.time) && Math.abs(Date.now() - current.time * 1000) <= 3600000)
        return { value: current.surface_pressure, label: '気象モデルの現地気圧・' + new Date(current.time * 1000).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }) };
    } catch {}
    signal.throwIfAborted();
    if (!Number.isFinite(point.elevation)) return null;
    return { value: 1013.25 * (1 - 2.25577e-5 * point.elevation) ** 5.25588, label: '標高から推定（標準大気）' };
  }

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
  return { open, localPressure };
})();
