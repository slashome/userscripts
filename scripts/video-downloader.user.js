// ==UserScript==
// @name         Video downloader
// @namespace    video-downloader
// @version      3.3.1
// @description  Adds a download button on HTML5 videos: progressive files and HLS (.m3u8) streams, including players that only expose a blob: URL
// @match        *://*/*
// @require      https://cdn.jsdelivr.net/npm/mux.js@7/dist/mux.min.js
// @grant        GM_download
// @grant        GM_xmlhttpRequest
// @connect      *
// @run-at       document-start
// ==/UserScript==

(() => {
  "use strict";

  const HLS_URL = /\.m3u8(\?|$)/i;
  const STREAM_URL = /\.(m3u8|mpd)(\?|$)/i;
  const QUALITY_IN_URL = /(\d{3,4})p?\.mp4/i;
  const BUTTON_LABEL = "⬇ MP4";
  const PROCESSED = "videoDl";
  const SEGMENT_CONCURRENCY = 6;
  const SEGMENT_RETRIES = 3;
  const LIVE_DEFAULT_TARGET_SECONDS = 4;
  const LIVE_MAX_FAILURES = 10;

  const capturedPlaylists = new Set();
  const playlistsByVideo = new WeakMap();
  const videoActivations = [];
  const ACTIVATION_WINDOW_MS = 3000;
  const MAX_ACTIVATIONS = 50;

  const sanitizeFilename = (name) =>
    name.replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 150) || "video";

  const pageTitle = () => sanitizeFilename(document.title);

  const request = (url, responseType, onProgress) =>
    new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        url,
        method: "GET",
        responseType,
        headers: { Referer: location.href },
        onprogress: ({ loaded, total }) => onProgress && total && onProgress(loaded / total),
        onload: ({ status, response, responseText }) =>
          status >= 200 && status < 300
            ? resolve(responseType === "text" ? responseText : response)
            : reject(new Error(`HTTP ${status} on ${url}`)),
        onerror: () => reject(new Error(`network error on ${url}`)),
        ontimeout: () => reject(new Error(`timeout on ${url}`)),
      });
    });

  const withRetries = async (attempts, task) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await task();
      } catch (error) {
        if (attempt >= attempts) throw error;
      }
    }
  };

  const mapWithConcurrency = async (items, limit, worker) => {
    const results = new Array(items.length);
    let next = 0;
    const runner = async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await worker(items[index], index);
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runner));
    return results;
  };

  const saveBlob = (blob, filename) => {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
  };

  const gmDownload = (url, filename) =>
    new Promise((resolve, reject) => {
      GM_download({
        url,
        name: filename,
        headers: { Referer: location.href },
        onload: resolve,
        onerror: (error) => reject(new Error(error?.error ?? "download failed")),
        ontimeout: () => reject(new Error("timeout")),
      });
    });

  const decodeEmbeddedUrl = (url) => {
    for (const value of url.searchParams.values()) {
      try {
        const decoded = atob(value);
        if (/^https?:\/\//.test(decoded)) return decoded;
      } catch {
        continue;
      }
    }
    return null;
  };

  const videoSources = (video) => [
    ...[...video.querySelectorAll("source")].map((source) => ({
      src: source.getAttribute("src"),
      type: source.type,
      size: Number(source.getAttribute("size")) || 0,
    })),
    { src: video.getAttribute("src"), type: "", size: 0 },
    { src: video.currentSrc, type: "", size: 0 },
  ].filter(({ src }) => src && !src.startsWith("blob:") && !src.startsWith("data:"));

  const findProgressiveSource = (video) => {
    const [best] = videoSources(video)
      .filter(({ src, type }) => !STREAM_URL.test(src) && !/mpegurl|dash/i.test(type))
      .map(({ src, size }) => {
        const url = new URL(src, location.href);
        return {
          urls: [decodeEmbeddedUrl(url), url.href].filter(Boolean),
          size: size || Number(url.pathname.match(QUALITY_IN_URL)?.[1]) || 0,
        };
      })
      .sort((a, b) => b.size - a.size);
    return best ? { kind: "progressive", urls: best.urls } : null;
  };

  const findDeclaredHlsSource = (video) => {
    const declared = videoSources(video).find(
      ({ src, type }) => HLS_URL.test(src) || /mpegurl/i.test(type)
    );
    return declared ? { kind: "hls", urls: [new URL(declared.src, location.href).href] } : null;
  };

  const findCapturedHlsSource = (video) => {
    const own = playlistsByVideo.get(video);
    if (own?.size) return { kind: "hls", urls: [...own] };
    const hasLoadedSource = Boolean(video.currentSrc);
    return hasLoadedSource && capturedPlaylists.size > 0 ? { kind: "hls", urls: [...capturedPlaylists] } : null;
  };

  const playsMediaSource = (video) => video.currentSrc.startsWith("blob:");

  const findSource = (video) =>
    (playsMediaSource(video) ? null : findProgressiveSource(video)) ??
    findDeclaredHlsSource(video) ??
    findCapturedHlsSource(video);

  const downloadProgressive = async (source, setLabel) => {
    const filename = `${pageTitle()}.mp4`;
    for (const url of source.urls) {
      try {
        setLabel("⏳");
        return await gmDownload(url, filename);
      } catch {
        try {
          const blob = await request(url, "blob", (ratio) => setLabel(`${Math.round(ratio * 100)} %`));
          return saveBlob(blob, filename);
        } catch {
          continue;
        }
      }
    }
    throw new Error("all download attempts failed");
  };

  const parseAttributes = (text) =>
    Object.fromEntries(
      [...text.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)].map(([, key, value]) => [
        key,
        value.replace(/^"|"$/g, ""),
      ])
    );

  const tagValue = (line) => line.slice(line.indexOf(":") + 1);

  const playlistLines = ({ text }) => text.split(/\r?\n/).map((line) => line.trim());

  const isMasterPlaylist = ({ text }) => text.includes("#EXT-X-STREAM-INF");

  const loadPlaylist = async (url) => ({ url, text: await request(url, "text") });

  const playlistDuration = (playlist) =>
    playlistLines(playlist)
      .filter((line) => line.startsWith("#EXTINF:"))
      .reduce((total, line) => total + (parseFloat(tagValue(line)) || 0), 0);

  const resolveCandidate = async (url) => {
    const playlist = await loadPlaylist(url);
    const tracks = await resolveTracks(playlist);
    return { ...tracks, fromMaster: isMasterPlaylist(playlist), duration: playlistDuration(tracks.video) };
  };

  const chooseTracks = async (urls, expectedDuration) => {
    const candidates = (await Promise.allSettled(urls.map(resolveCandidate)))
      .filter(({ status }) => status === "fulfilled")
      .map(({ value }) => value);
    if (candidates.length === 0) throw new Error("no playlist could be loaded");
    const durationKnown = Number.isFinite(expectedDuration) && expectedDuration > 0;
    const mismatch = ({ duration }) =>
      Math.round(durationKnown ? Math.abs(duration - expectedDuration) : -duration);
    const [best] = candidates.sort((a, b) => mismatch(a) - mismatch(b) || b.fromMaster - a.fromMaster);
    return best;
  };

  const resolveTracks = async (playlist) => {
    if (!isMasterPlaylist(playlist)) return { video: playlist, audio: null };
    const lines = playlistLines(playlist);
    const variants = lines.flatMap((line, index) => {
      if (!line.startsWith("#EXT-X-STREAM-INF:")) return [];
      const uri = lines.slice(index + 1).find((next) => next && !next.startsWith("#"));
      const { BANDWIDTH, RESOLUTION, AUDIO } = parseAttributes(tagValue(line));
      return uri
        ? [{
            url: new URL(uri, playlist.url).href,
            height: Number(RESOLUTION?.split("x")[1]) || 0,
            bandwidth: Number(BANDWIDTH) || 0,
            audioGroup: AUDIO ?? null,
          }]
        : [];
    });
    const [best] = variants.sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);
    if (!best) throw new Error("no variant in master playlist");

    const [audioRendition] = lines
      .filter((line) => line.startsWith("#EXT-X-MEDIA:"))
      .map((line) => parseAttributes(tagValue(line)))
      .filter(({ TYPE, URI, ...rest }) => TYPE === "AUDIO" && URI && rest["GROUP-ID"] === best.audioGroup)
      .sort((a, b) => (b.DEFAULT === "YES") - (a.DEFAULT === "YES"));

    const [video, audio] = await Promise.all([
      loadPlaylist(best.url),
      audioRendition ? loadPlaylist(new URL(audioRendition.URI, playlist.url).href) : null,
    ]);
    return { video, audio };
  };

  const parseMediaPlaylist = (playlist) => {
    let sequence = 0;
    let key = null;
    let initUrl = null;
    let duration = 0;
    const segments = [];
    for (const line of playlistLines(playlist)) {
      if (!line) continue;
      if (line.startsWith("#EXTINF:")) {
        duration = parseFloat(tagValue(line)) || 0;
      } else if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
        sequence = Number(tagValue(line)) || 0;
      } else if (line.startsWith("#EXT-X-KEY:")) {
        const { METHOD, URI, IV } = parseAttributes(tagValue(line));
        if (METHOD !== "NONE" && METHOD !== "AES-128") throw new Error(`unsupported encryption ${METHOD}`);
        key = METHOD === "NONE" ? null : { url: new URL(URI, playlist.url).href, iv: IV ?? null };
      } else if (line.startsWith("#EXT-X-MAP:")) {
        initUrl = new URL(parseAttributes(tagValue(line)).URI, playlist.url).href;
      } else if (!line.startsWith("#")) {
        segments.push({ url: new URL(line, playlist.url).href, key, duration, sequence: sequence + segments.length });
      }
    }
    if (segments.length === 0) throw new Error("empty media playlist");
    return { initUrl, segments };
  };

  const ivFor = ({ key, sequence }) => {
    const iv = new Uint8Array(16);
    if (key.iv) {
      const hex = key.iv.replace(/^0x/i, "").padStart(32, "0");
      iv.forEach((_, index) => (iv[index] = parseInt(hex.substr(index * 2, 2), 16)));
    } else {
      new DataView(iv.buffer).setUint32(12, sequence);
    }
    return iv;
  };

  const createDecryptor = () => {
    const keys = new Map();
    const importKey = (url) => {
      if (!keys.has(url)) {
        keys.set(
          url,
          request(url, "arraybuffer").then((raw) =>
            crypto.subtle.importKey("raw", raw, "AES-CBC", false, ["decrypt"])
          )
        );
      }
      return keys.get(url);
    };
    return async (segment, data) =>
      segment.key
        ? crypto.subtle.decrypt({ name: "AES-CBC", iv: ivFor(segment) }, await importKey(segment.key.url), data)
        : data;
  };

  const readBoxes = (view, start, end) => {
    const boxes = [];
    let offset = start;
    while (offset + 8 <= end) {
      const declared = view.getUint32(offset);
      const header = declared === 1 ? 16 : 8;
      const size = declared === 1 ? Number(view.getBigUint64(offset + 8)) : declared === 0 ? end - offset : declared;
      if (size < header || offset + size > end) break;
      const type = String.fromCharCode(...new Uint8Array(view.buffer, view.byteOffset + offset + 4, 4));
      boxes.push({ type, start: offset, body: offset + header, end: offset + size });
      offset += size;
    }
    return boxes;
  };

  const childBoxes = (view, parent, type) =>
    readBoxes(view, parent.body, parent.end).filter((box) => box.type === type);

  const versionedField = (view, box, offsetV0, offsetV1) =>
    box.body + (view.getUint8(box.body) === 1 ? offsetV1 : offsetV0);

  const readTimescales = (init) => {
    const view = new DataView(init);
    const timescales = new Map();
    const [moov] = readBoxes(view, 0, view.byteLength).filter(({ type }) => type === "moov");
    for (const trak of moov ? childBoxes(view, moov, "trak") : []) {
      const [tkhd] = childBoxes(view, trak, "tkhd");
      const [mdhd] = childBoxes(view, trak, "mdia").flatMap((mdia) => childBoxes(view, mdia, "mdhd"));
      if (!tkhd || !mdhd) continue;
      timescales.set(
        view.getUint32(versionedField(view, tkhd, 12, 20)),
        view.getUint32(versionedField(view, mdhd, 12, 20))
      );
    }
    return timescales;
  };

  const readDecodeTime = (view, tfdt) =>
    view.getUint8(tfdt.body) === 1 ? view.getBigUint64(tfdt.body + 4) : BigInt(view.getUint32(tfdt.body + 4));

  const writeDecodeTime = (view, tfdt, time) =>
    view.getUint8(tfdt.body) === 1
      ? view.setBigUint64(tfdt.body + 4, time)
      : view.setUint32(tfdt.body + 4, Number(time));

  const fragmentDecodeTimes = (view, moof) =>
    childBoxes(view, moof, "traf").flatMap((traf) => {
      const [tfhd] = childBoxes(view, traf, "tfhd");
      const [tfdt] = childBoxes(view, traf, "tfdt");
      return tfhd && tfdt ? [{ view, tfdt, trackId: view.getUint32(tfhd.body + 4) }] : [];
    });

  const rebaseFragmentedMp4 = (init, segments) => {
    const timescales = readTimescales(init);
    const boxes = segments.flatMap((buffer) => {
      const view = new DataView(buffer);
      return readBoxes(view, 0, view.byteLength)
        .filter(({ type }) => type !== "sidx")
        .map((box) => ({ view, box }));
    });
    const decodeTimes = boxes
      .filter(({ box }) => box.type === "moof")
      .flatMap(({ view, box }) => fragmentDecodeTimes(view, box))
      .filter(({ trackId }) => timescales.has(trackId));
    if (decodeTimes.length === 0) return segments;
    const baseSeconds = decodeTimes.reduce(
      (min, { view, tfdt, trackId }) => Math.min(min, Number(readDecodeTime(view, tfdt)) / timescales.get(trackId)),
      Infinity
    );
    for (const { view, tfdt, trackId } of decodeTimes) {
      const shift = BigInt(Math.floor(baseSeconds * timescales.get(trackId)));
      const time = readDecodeTime(view, tfdt);
      writeDecodeTime(view, tfdt, time > shift ? time - shift : 0n);
    }
    return boxes.map(({ view, box }) => new Uint8Array(view.buffer, view.byteOffset + box.start, box.end - box.start));
  };

  const rebaseOrKeep = (init, segments) => {
    try {
      return rebaseFragmentedMp4(init, segments);
    } catch (error) {
      console.warn("[video-downloader] timestamps left as is:", error);
      return segments;
    }
  };

  const transmuxToMp4 = (buffers) => {
    if (typeof muxjs === "undefined") throw new Error("mux.js not loaded");
    const transmuxer = new muxjs.mp4.Transmuxer();
    let initSegment = null;
    const fragments = [];
    transmuxer.on("data", (output) => {
      initSegment ??= new Uint8Array(output.initSegment);
      fragments.push(new Uint8Array(output.data));
    });
    for (const buffer of buffers) {
      transmuxer.push(new Uint8Array(buffer));
      transmuxer.flush();
    }
    if (!initSegment || fragments.length === 0) throw new Error("transmux produced no output");
    return new Blob([initSegment, ...fragments], { type: "video/mp4" });
  };

  const downloadTrack = async (playlist, onProgress) => {
    const { initUrl, segments } = parseMediaPlaylist(playlist);
    const decrypt = createDecryptor();
    let done = 0;
    const buffers = await mapWithConcurrency(segments, SEGMENT_CONCURRENCY, async (segment) => {
      const data = await withRetries(SEGMENT_RETRIES, () => request(segment.url, "arraybuffer"));
      const plain = await decrypt(segment, data);
      onProgress(++done / segments.length);
      return plain;
    });
    return assembleTrack(initUrl ? await request(initUrl, "arraybuffer") : null, buffers);
  };

  const assembleTrack = (init, buffers) => {
    if (init) {
      return { blob: new Blob([init, ...rebaseOrKeep(init, buffers)], { type: "video/mp4" }), extension: "mp4" };
    }
    try {
      return { blob: transmuxToMp4(buffers), extension: "mp4" };
    } catch {
      return { blob: new Blob(buffers, { type: "video/mp2t" }), extension: "ts" };
    }
  };

  const isLivePlaylist = ({ text }) => !text.includes("#EXT-X-ENDLIST");

  const pollInterval = (playlist) => {
    const line = playlistLines(playlist).find((entry) => entry.startsWith("#EXT-X-TARGETDURATION:"));
    const target = (line && Number(tagValue(line))) || LIVE_DEFAULT_TARGET_SECONDS;
    return (target * 1000) / 2;
  };

  const createTrackRecorder = (url) => {
    const decrypt = createDecryptor();
    const seen = new Set();
    let initUrl = null;
    let init = null;
    let buffers = [];
    let seconds = 0;

    const poll = async () => {
      const playlist = await loadPlaylist(url);
      const parsed = parseMediaPlaylist(playlist);
      initUrl ??= parsed.initUrl;
      for (const segment of parsed.segments) {
        if (seen.has(segment.url)) continue;
        seen.add(segment.url);
        const data = await withRetries(SEGMENT_RETRIES, () => request(segment.url, "arraybuffer"));
        buffers.push(await decrypt(segment, data));
        seconds += segment.duration;
      }
      return playlist;
    };

    const takeRecording = async () => {
      if (buffers.length === 0) return null;
      if (initUrl) init ??= await request(initUrl, "arraybuffer");
      const taken = buffers;
      buffers = [];
      return assembleTrack(init?.slice(0), taken);
    };

    return { poll, takeRecording, seconds: () => seconds };
  };

  const clock = (seconds) => {
    const total = Math.floor(seconds);
    const parts = [Math.floor(total / 3600), Math.floor(total / 60) % 60, total % 60];
    return parts.map((value) => String(value).padStart(2, "0")).join(":");
  };

  const timestamp = (date) =>
    `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")} ` +
    `${String(date.getHours()).padStart(2, "0")}-${String(date.getMinutes()).padStart(2, "0")}-${String(date.getSeconds()).padStart(2, "0")}`;

  const saveTracks = (tracks, name) => {
    const [video, audio] = tracks;
    if (!video) return;
    if (!audio) return saveBlob(video.blob, `${name}.${video.extension}`);
    const videoName = `${name}.video.${video.extension}`;
    const audioName = `${name}.audio.${audio.extension}`;
    saveBlob(video.blob, videoName);
    saveBlob(audio.blob, audioName);
    console.info(
      "[video-downloader] separate audio track, merge with:",
      `ffmpeg -i "${videoName}" -i "${audioName}" -c copy "${name}.mp4"`
    );
  };

  const recordLive = async ({ video, audio }, setLabel, onLiveStart) => {
    const recorders = [video, audio].filter(Boolean).map((playlist) => createTrackRecorder(playlist.url));
    const [mainRecorder] = recorders;
    const title = pageTitle();
    let stopped = false;
    let wake = () => {};
    onLiveStart(() => {
      stopped = true;
      wake();
    });
    const startedAt = new Date();
    let failures = 0;
    let interval = LIVE_DEFAULT_TARGET_SECONDS * 500;
    while (!stopped) {
      try {
        const [playlist] = await Promise.all(recorders.map((recorder) => recorder.poll()));
        failures = 0;
        interval = pollInterval(playlist);
        if (!isLivePlaylist(playlist)) break;
      } catch (error) {
        console.warn("[video-downloader] live poll failed:", error);
        if (++failures >= LIVE_MAX_FAILURES) break;
      }
      setLabel(`● REC ${clock(mainRecorder.seconds())} ■`);
      if (stopped) break;
      await new Promise((resolve) => {
        wake = resolve;
        setTimeout(resolve, interval);
      });
    }
    setLabel("⏳ saving");
    const tracks = await Promise.all(recorders.map((recorder) => recorder.takeRecording()));
    saveTracks(tracks, `${title} ${timestamp(startedAt)}`);
  };

  const downloadHls = async (source, element, setLabel, onLiveStart) => {
    setLabel("⏳ playlist");
    const { video, audio } = await chooseTracks(source.urls, element.duration);
    if (isLivePlaylist(video)) return recordLive({ video, audio }, setLabel, onLiveStart);
    const percent = (ratio) => `${Math.round(ratio * 100)} %`;

    const videoTrack = await downloadTrack(video, (ratio) =>
      setLabel(audio ? `video ${percent(ratio)}` : percent(ratio))
    );
    const audioTrack = audio && (await downloadTrack(audio, (ratio) => setLabel(`audio ${percent(ratio)}`)));
    saveTracks([videoTrack, audioTrack], pageTitle());
  };

  const download = (source, video, setLabel, onLiveStart) =>
    source.kind === "hls"
      ? downloadHls(source, video, setLabel, onLiveStart)
      : downloadProgressive(source, setLabel);

  const createButton = (video) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = BUTTON_LABEL;
    Object.assign(button.style, {
      position: "absolute",
      top: "0",
      left: "0",
      zIndex: "2147483647",
      padding: "4px 10px",
      font: "600 13px/1.4 system-ui, sans-serif",
      color: "#fff",
      background: "rgba(0, 0, 0, 0.7)",
      border: "1px solid rgba(255, 255, 255, 0.4)",
      borderRadius: "6px",
      cursor: "pointer",
    });
    const setLabel = (label) => {
      button.textContent = label;
      placeButton(video, button);
    };

    let stopLive = null;
    const onLiveStart = (stop) => {
      stopLive = stop;
      button.disabled = false;
      button.title = "Stop and save the recording";
    };

    button.addEventListener("click", async (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (stopLive) {
        stopLive();
        stopLive = null;
        button.disabled = true;
        return;
      }
      const source = findSource(video);
      if (!source) return setLabel("✖ no source");
      button.disabled = true;
      try {
        await download(source, video, setLabel, onLiveStart);
        setLabel("✔ done");
      } catch (error) {
        console.error("[video-downloader]", error);
        setLabel("✖ failed");
      } finally {
        stopLive = null;
        button.disabled = false;
        button.title = "";
        setTimeout(() => setLabel(BUTTON_LABEL), 4000);
      }
    });
    return button;
  };

  const BUTTON_INSET = 8;
  const buttons = new Map();

  const placeButton = (video, button) => {
    const rect = video.getBoundingClientRect();
    const visible = rect.width > 0 && rect.height > 0;
    button.style.display = visible ? "" : "none";
    if (!visible) return;
    button.style.top = `${rect.top + scrollY + BUTTON_INSET}px`;
    button.style.left = `${rect.right + scrollX - button.offsetWidth - BUTTON_INSET}px`;
  };

  const placeAllButtons = () => {
    for (const [video, button] of buttons) {
      if (video.isConnected) {
        placeButton(video, button);
      } else {
        button.remove();
        buttons.delete(video);
      }
    }
  };

  const videoResizeObserver = new ResizeObserver(placeAllButtons);

  const attach = (video) => {
    if (video.dataset[PROCESSED] || !findSource(video)) return;
    video.dataset[PROCESSED] = "1";
    const button = createButton(video);
    document.body.append(button);
    buttons.set(video, button);
    videoResizeObserver.observe(video);
    placeButton(video, button);
  };

  let scanScheduled = false;
  const scheduleScan = () => {
    if (scanScheduled) return;
    scanScheduled = true;
    requestAnimationFrame(() => {
      scanScheduled = false;
      if (!document.body) return;
      document.querySelectorAll("video").forEach(attach);
      placeAllButtons();
    });
  };

  const recordActivation = ({ target }) => {
    if (!(target instanceof HTMLVideoElement)) return;
    videoActivations.push({ video: target, time: performance.now() });
    if (videoActivations.length > MAX_ACTIVATIONS) videoActivations.shift();
  };

  const assignPlaylist = (url, requestedAt) => {
    const [nearest] = videoActivations
      .map((activation) => ({ ...activation, distance: Math.abs(activation.time - requestedAt) }))
      .filter(({ distance }) => distance <= ACTIVATION_WINDOW_MS)
      .sort((a, b) => a.distance - b.distance);
    if (!nearest) return;
    if (!playlistsByVideo.has(nearest.video)) playlistsByVideo.set(nearest.video, new Set());
    playlistsByVideo.get(nearest.video).add(url);
    scheduleScan();
  };

  const recordResource = ({ name, startTime }) => {
    if (!HLS_URL.test(name)) return;
    capturedPlaylists.add(name);
    setTimeout(() => assignPlaylist(name, startTime), ACTIVATION_WINDOW_MS);
    scheduleScan();
  };

  addEventListener("loadstart", recordActivation, true);
  addEventListener("play", recordActivation, true);

  performance.getEntriesByType("resource").forEach(recordResource);
  new PerformanceObserver((list) => list.getEntries().forEach(recordResource)).observe({
    type: "resource",
    buffered: true,
  });

  addEventListener("scroll", placeAllButtons, { capture: true, passive: true });
  addEventListener("resize", placeAllButtons, { passive: true });

  new MutationObserver(scheduleScan).observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["src"],
  });
  scheduleScan();
})();
