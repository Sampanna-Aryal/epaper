"use strict";

// ============================================================================
// EDIT THESE SETTINGS (MUST MATCH epaper_mqtt/config.h ON THE ESP32-S3)
// ============================================================================
// Browser on GitHub Pages (HTTPS) MUST use secure WebSockets (wss://).
const MQTT_BROKER_URL = "wss://broker.emqx.io:8084/mqtt";

// Unique randomized base topic — keep identical in epaper_mqtt/config.h.
const BASE_TOPIC = "epaper/4e0acf27668f4dabaf98d8d5/frame";

// Default MQTT retain setting so the ESP32 restores the latest frame on reboot.
const DEFAULT_RETAIN = true;

// ============================================================================
// DISPLAY BYTE SPECS (MATCHES convert_image.py & GxEPD2_750c_Z90 EXACTLY)
// ============================================================================
// Resolution:          880 x 528 px (landscape, display.setRotation(0))
// Color planes:        2 planes — black_bitmap (58,080 B), then red_bitmap (58,080 B)
// Total frame size:    116,160 bytes (110 bytes/row x 528 rows x 2 planes)
// Scan & bit order:    Row-major left-to-right, top-to-bottom, 1 bpp MSB-first (0x80 >> bit)
// Polarity/inversion:  No inversion (1 = draw color, 0 = white/transparent)
const EPD_WIDTH = 880;
const EPD_HEIGHT = 528;
const BYTES_PER_ROW = EPD_WIDTH / 8; // 110
const PLANE_BYTES = BYTES_PER_ROW * EPD_HEIGHT; // 58,080
const FRAME_BYTES = PLANE_BYTES * 2; // 116,160

// Smart payload sizing:
// PubSubClient::setBufferSize(uint16_t) has a hard ceiling of 65,535 bytes,
// so 116,160 bytes MUST use chunked transfer. Smaller displays (<= 16,384 B)
// automatically switch to single-packet mode.
const SINGLE_PACKET_MAX_BYTES = 16384;
const USE_CHUNKED_TRANSFER = FRAME_BYTES > SINGLE_PACKET_MAX_BYTES;
const CHUNK_SIZE = 8192; // 14 x 8,192 B + 1 x 1,472 B = 116,160 B
const TOTAL_CHUNKS = Math.ceil(FRAME_BYTES / CHUNK_SIZE); // 15
const CHUNK_HEADER_BYTES = 12; // uint32 frameId, uint16 idx, uint16 total, uint32 totalBytes
const CHUNK_DELAY_MS = 45; // Gentle pacing for public MQTT broker rate limits

// Subtopics derived from BASE_TOPIC
const TOPIC_START = `${BASE_TOPIC}/start`;
const TOPIC_CHUNK_PREFIX = `${BASE_TOPIC}/chunk`;
const TOPIC_END = `${BASE_TOPIC}/end`;
const TOPIC_STATUS = `${BASE_TOPIC}/status`;

// Exact RGB palettes matching convert_image.py
const PALETTE_BWR = [
  [0, 0, 0],       // 0: Black
  [255, 255, 255], // 1: White
  [255, 0, 0],     // 2: Red
];
const PALETTE_BW = [
  [0, 0, 0],       // 0: Black
  [255, 255, 255], // 1: White
];

const COLOR_HEX = {
  black: "#000000",
  white: "#FFFFFF",
  red: "#FF0000",
};

// ============================================================================
// CRC32 (IEEE 802.3, polynomial 0xEDB88320 — matches ESP32 firmware)
// ============================================================================
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC32_TABLE[i] = c >>> 0;
}

function computeCrc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function formatHex8(num) {
  return (num >>> 0).toString(16).toUpperCase().padStart(8, "0");
}

function randomHex(byteCount) {
  const arr = new Uint8Array(byteCount);
  if (window.crypto && typeof window.crypto.getRandomValues === "function") {
    window.crypto.getRandomValues(arr);
  } else {
    for (let i = 0; i < byteCount; i++) {
      arr[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

function randomNonZeroUint32() {
  const arr = new Uint32Array(1);
  let value = 0;
  while (value === 0) {
    if (window.crypto && typeof window.crypto.getRandomValues === "function") {
      window.crypto.getRandomValues(arr);
      value = arr[0] >>> 0;
    } else {
      value = (Math.floor(Math.random() * 0xffffffff) + 1) >>> 0;
    }
  }
  return value;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ============================================================================
// QUANTIZATION, DITHERING & 1-BPP PLANE PACKING
// ============================================================================
function nearestPaletteIndex(r, g, b, palette) {
  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < palette.length; i++) {
    const dr = r - palette[i][0];
    const dg = g - palette[i][1];
    const db = b - palette[i][2];
    const dist = dr * dr + dg * dg + db * db;
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function applyBrightnessContrast(work, brightness, contrast) {
  if (brightness === 0 && contrast === 0) return;
  // Standard contrast factor for range [-60, 60] mapped smoothly
  const c = contrast * 2.55;
  const factor = (259 * (c + 255)) / (255 * (259 - c));
  for (let i = 0; i < work.length; i++) {
    const v = factor * (work[i] + brightness - 128) + 128;
    work[i] = v < 0 ? 0 : (v > 255 ? 255 : v);
  }
}

function quantizeImageData(imageData, palette, useDither, brightness = 0, contrast = 0) {
  const data = imageData.data;
  const pixelCount = EPD_WIDTH * EPD_HEIGHT;
  const work = new Float32Array(pixelCount * 3);

  for (let i = 0, j = 0; i < pixelCount; i++, j += 4) {
    work[i * 3] = data[j];
    work[i * 3 + 1] = data[j + 1];
    work[i * 3 + 2] = data[j + 2];
  }

  applyBrightnessContrast(work, brightness, contrast);

  const diffuse = (idx, er, eg, eb, weight) => {
    const o = idx * 3;
    work[o] += er * weight;
    work[o + 1] += eg * weight;
    work[o + 2] += eb * weight;
  };

  for (let y = 0; y < EPD_HEIGHT; y++) {
    const rowStart = y * EPD_WIDTH;
    for (let x = 0; x < EPD_WIDTH; x++) {
      const pIdx = rowStart + x;
      const o = pIdx * 3;

      const oldR = work[o] < 0 ? 0 : (work[o] > 255 ? 255 : work[o]);
      const oldG = work[o + 1] < 0 ? 0 : (work[o + 1] > 255 ? 255 : work[o + 1]);
      const oldB = work[o + 2] < 0 ? 0 : (work[o + 2] > 255 ? 255 : work[o + 2]);

      const chosenIdx = nearestPaletteIndex(oldR, oldG, oldB, palette);
      const chosen = palette[chosenIdx];

      const out = pIdx * 4;
      data[out] = chosen[0];
      data[out + 1] = chosen[1];
      data[out + 2] = chosen[2];
      data[out + 3] = 255;

      if (useDither) {
        const er = oldR - chosen[0];
        const eg = oldG - chosen[1];
        const eb = oldB - chosen[2];

        if (x + 1 < EPD_WIDTH) diffuse(pIdx + 1, er, eg, eb, 7 / 16);
        if (y + 1 < EPD_HEIGHT) {
          if (x > 0) diffuse(pIdx + EPD_WIDTH - 1, er, eg, eb, 3 / 16);
          diffuse(pIdx + EPD_WIDTH, er, eg, eb, 5 / 16);
          if (x + 1 < EPD_WIDTH) diffuse(pIdx + EPD_WIDTH + 1, er, eg, eb, 1 / 16);
        }
      }
    }
  }
}

/**
 * Packs the unified 880x528 canvas into exact GxEPD2 dual-plane 1-bpp MSB-first bytes:
 *   bytes[0 .. 58079]      = black_bitmap (1 = black pixel)
 *   bytes[58080 .. 116159] = red_bitmap   (1 = red pixel)
 *   where both bits are 0  = white pixel
 */
function packFrameFromCanvas(ctx, allowRed) {
  const palette = allowRed ? PALETTE_BWR : PALETTE_BW;
  const imgData = ctx.getImageData(0, 0, EPD_WIDTH, EPD_HEIGHT);
  const data = imgData.data;
  const frame = new Uint8Array(FRAME_BYTES);

  let blackCount = 0;
  let redCount = 0;
  let whiteCount = 0;

  for (let y = 0; y < EPD_HEIGHT; y++) {
    const rowOffset = y * EPD_WIDTH;
    const byteRowOffset = y * BYTES_PER_ROW;
    for (let bx = 0; bx < BYTES_PER_ROW; bx++) {
      let bVal = 0;
      let rVal = 0;
      for (let bit = 0; bit < 8; bit++) {
        const pxOffset = (rowOffset + bx * 8 + bit) * 4;
        const p = nearestPaletteIndex(data[pxOffset], data[pxOffset + 1], data[pxOffset + 2], palette);
        if (p === 0) {
          bVal |= 0x80 >> bit;
          blackCount++;
        } else if (p === 2) {
          rVal |= 0x80 >> bit;
          redCount++;
        } else {
          whiteCount++;
        }
      }
      frame[byteRowOffset + bx] = bVal;
      frame[PLANE_BYTES + byteRowOffset + bx] = rVal;
    }
  }

  return {
    bytes: frame,
    crc32: computeCrc32(frame),
    blackCount,
    redCount,
    whiteCount,
  };
}

function buildChunkPacket(frameId, chunkIndex, totalChunks, totalBytes, slice) {
  const packet = new Uint8Array(CHUNK_HEADER_BYTES + slice.length);
  const view = new DataView(packet.buffer);
  view.setUint32(0, frameId >>> 0, true);
  view.setUint16(4, chunkIndex, true);
  view.setUint16(6, totalChunks, true);
  view.setUint32(8, totalBytes >>> 0, true);
  packet.set(slice, CHUNK_HEADER_BYTES);
  return packet;
}

// ============================================================================
// DOM & APP STATE
// ============================================================================
const epdCanvas = document.getElementById("epdCanvas");
const epdCtx = epdCanvas.getContext("2d", { willReadFrequently: true });

// Offscreen staging canvas holds full-color raster before palette quantization
const stagingCanvas = document.createElement("canvas");
stagingCanvas.width = EPD_WIDTH;
stagingCanvas.height = EPD_HEIGHT;
const stagingCtx = stagingCanvas.getContext("2d", { willReadFrequently: true });

const els = {
  brokerBadge: document.getElementById("brokerBadge"),
  brokerStatusText: document.getElementById("brokerStatusText"),
  deviceBadge: document.getElementById("deviceBadge"),
  deviceStatusText: document.getElementById("deviceStatusText"),
  metricBytes: document.getElementById("metricBytes"),
  metricPlanes: document.getElementById("metricPlanes"),
  metricMode: document.getElementById("metricMode"),
  metricCrc: document.getElementById("metricCrc"),
  barBlack: document.getElementById("barBlack"),
  barRed: document.getElementById("barRed"),
  barWhite: document.getElementById("barWhite"),
  colorStats: document.getElementById("colorStats"),
  tabPhoto: document.getElementById("tabPhoto"),
  tabText: document.getElementById("tabText"),
  panelPhoto: document.getElementById("panelPhoto"),
  panelText: document.getElementById("panelText"),
  dropZone: document.getElementById("dropZone"),
  photoInput: document.getElementById("photoInput"),
  photoMeta: document.getElementById("photoMeta"),
  paletteMode: document.getElementById("paletteMode"),
  fitMode: document.getElementById("fitMode"),
  containBgField: document.getElementById("containBgField"),
  containBg: document.getElementById("containBg"),
  containScaleField: document.getElementById("containScaleField"),
  containScale: document.getElementById("containScale"),
  containScaleOut: document.getElementById("containScaleOut"),
  brightness: document.getElementById("brightness"),
  brightnessOut: document.getElementById("brightnessOut"),
  contrast: document.getElementById("contrast"),
  contrastOut: document.getElementById("contrastOut"),
  ditherToggle: document.getElementById("ditherToggle"),
  textInput: document.getElementById("textInput"),
  fontSize: document.getElementById("fontSize"),
  fontSizeOut: document.getElementById("fontSizeOut"),
  textAlign: document.getElementById("textAlign"),
  textColor: document.getElementById("textColor"),
  bgColor: document.getElementById("bgColor"),
  boldToggle: document.getElementById("boldToggle"),
  borderToggle: document.getElementById("borderToggle"),
  retainToggle: document.getElementById("retainToggle"),
  sendBtn: document.getElementById("sendBtn"),
  progressWrap: document.getElementById("progressWrap"),
  uploadProgress: document.getElementById("uploadProgress"),
  progressLabel: document.getElementById("progressLabel"),
  sendFeedback: document.getElementById("sendFeedback"),
  detailBroker: document.getElementById("detailBroker"),
  detailTopic: document.getElementById("detailTopic"),
  detailClientId: document.getElementById("detailClientId"),
  copyTopicBtn: document.getElementById("copyTopicBtn"),
  clearRetainedBtn: document.getElementById("clearRetainedBtn"),
};

const clientId = `epaper_web_${randomHex(4)}`;
let activeMode = "photo";
let loadedImage = null; // ImageBitmap or HTMLImageElement
let loadedImageWidth = 0;
let loadedImageHeight = 0;
let currentPacked = null;
let mqttClient = null;
let isConnected = false;
let isSending = false;
let renderRafId = null;

function scheduleRender() {
  if (renderRafId !== null) return;
  renderRafId = window.requestAnimationFrame(() => {
    renderRafId = null;
    renderAndPack();
  });
}

// ============================================================================
// RENDERING PIPELINE (SHARED UNIFIED 880x528 CANVAS)
// ============================================================================
function drawSampleCard(ctx) {
  ctx.fillStyle = COLOR_HEX.white;
  ctx.fillRect(0, 0, EPD_WIDTH, EPD_HEIGHT);

  ctx.strokeStyle = COLOR_HEX.black;
  ctx.lineWidth = 8;
  ctx.strokeRect(20, 20, EPD_WIDTH - 40, EPD_HEIGHT - 40);

  ctx.fillStyle = COLOR_HEX.red;
  ctx.fillRect(24, 24, EPD_WIDTH - 48, 86);

  ctx.fillStyle = COLOR_HEX.white;
  ctx.font = "700 44px system-ui, -apple-system, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("E-PAPER LIVE DISPLAY", EPD_WIDTH / 2, 68);

  ctx.fillStyle = COLOR_HEX.black;
  ctx.font = "700 40px system-ui, -apple-system, sans-serif";
  ctx.fillText("880 × 528 · 3-Color", EPD_WIDTH / 2, 235);

  ctx.font = "500 28px system-ui, -apple-system, sans-serif";
  ctx.fillText("Upload a photo or switch to Text Message", EPD_WIDTH / 2, 305);
  ctx.fillText("then click Send to E-Paper Display.", EPD_WIDTH / 2, 350);

  ctx.fillStyle = COLOR_HEX.red;
  ctx.fillRect(EPD_WIDTH / 2 - 120, 412, 240, 8);
}

function drawPhotoToStaging(ctx) {
  if (!loadedImage) {
    drawSampleCard(ctx);
    return;
  }

  const iw = loadedImageWidth;
  const ih = loadedImageHeight;
  const fitMode = els.fitMode.value;

  if (fitMode === "contain") {
    const bg = els.containBg.value === "white" ? COLOR_HEX.white : COLOR_HEX.black;
    const scaleFactor = Number(els.containScale.value) / 100;
    const maxW = EPD_WIDTH * scaleFactor;
    const maxH = EPD_HEIGHT * scaleFactor;
    const ratio = Math.min(maxW / iw, maxH / ih);
    const drawW = Math.round(iw * ratio);
    const drawH = Math.round(ih * ratio);
    const dx = Math.floor((EPD_WIDTH - drawW) / 2);
    const dy = Math.floor((EPD_HEIGHT - drawH) / 2);

    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, EPD_WIDTH, EPD_HEIGHT);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(loadedImage, dx, dy, drawW, drawH);
  } else {
    // Cover crop (exact match to Pillow ImageOps.fit centered crop)
    const srcAspect = iw / ih;
    const dstAspect = EPD_WIDTH / EPD_HEIGHT;
    let sx = 0;
    let sy = 0;
    let sw = iw;
    let sh = ih;

    if (srcAspect > dstAspect) {
      sw = ih * dstAspect;
      sx = (iw - sw) / 2;
    } else if (srcAspect < dstAspect) {
      sh = iw / dstAspect;
      sy = (ih - sh) / 2;
    }

    ctx.fillStyle = COLOR_HEX.white;
    ctx.fillRect(0, 0, EPD_WIDTH, EPD_HEIGHT);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(loadedImage, sx, sy, sw, sh, 0, 0, EPD_WIDTH, EPD_HEIGHT);
  }
}

function wrapTextLines(ctx, text, maxWidth) {
  const paragraphs = text.replace(/\r\n/g, "\n").split("\n");
  const lines = [];

  for (const para of paragraphs) {
    if (para.trim() === "") {
      lines.push("");
      continue;
    }
    const words = para.split(/\s+/);
    let current = "";

    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (ctx.measureText(candidate).width <= maxWidth) {
        current = candidate;
      } else {
        if (current) {
          lines.push(current);
          current = "";
        }
        // Break overly long single words so nothing clips off the edge
        if (ctx.measureText(word).width <= maxWidth) {
          current = word;
        } else {
          let chunk = "";
          for (const ch of word) {
            if (chunk && ctx.measureText(chunk + ch).width > maxWidth) {
              lines.push(chunk);
              chunk = ch;
            } else {
              chunk += ch;
            }
          }
          current = chunk;
        }
      }
    }
    if (current) lines.push(current);
  }

  return lines.length > 0 ? lines : [""];
}

function drawTextToStaging(ctx) {
  const bg = COLOR_HEX[els.bgColor.value];
  const fg = COLOR_HEX[els.textColor.value];
  const fontSize = Number(els.fontSize.value);
  const align = els.textAlign.value;
  const isBold = els.boldToggle.checked;
  const drawBorder = els.borderToggle.checked;
  const text = els.textInput.value || "";

  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, EPD_WIDTH, EPD_HEIGHT);

  const paddingX = drawBorder ? 64 : 44;
  const paddingY = drawBorder ? 58 : 40;

  if (drawBorder) {
    // Pick a visible accent border color that contrasts with the background
    const borderColor = els.bgColor.value === "red"
      ? (els.textColor.value === "black" ? COLOR_HEX.black : COLOR_HEX.white)
      : COLOR_HEX.red;
    ctx.strokeStyle = borderColor;
    ctx.lineWidth = 10;
    ctx.strokeRect(20, 20, EPD_WIDTH - 40, EPD_HEIGHT - 40);
  }

  ctx.fillStyle = fg;
  ctx.font = `${isBold ? "700" : "500"} ${fontSize}px system-ui, -apple-system, BlinkMacSystemFont, sans-serif`;
  ctx.textBaseline = "middle";
  ctx.textAlign = align;

  const maxWidth = EPD_WIDTH - paddingX * 2;
  const maxHeight = EPD_HEIGHT - paddingY * 2;
  const lineHeight = Math.round(fontSize * 1.25);
  const lines = wrapTextLines(ctx, text, maxWidth);

  const totalTextHeight = lines.length * lineHeight;
  let startY = Math.round((EPD_HEIGHT - totalTextHeight) / 2 + lineHeight / 2);
  if (totalTextHeight > maxHeight) {
    startY = paddingY + Math.round(lineHeight / 2);
  }

  const xPos = align === "left"
    ? paddingX
    : (align === "right" ? EPD_WIDTH - paddingX : EPD_WIDTH / 2);

  for (let i = 0; i < lines.length; i++) {
    const y = startY + i * lineHeight;
    if (y - lineHeight / 2 > EPD_HEIGHT - paddingY + 12) break;
    ctx.fillText(lines[i], xPos, y);
  }
}

function updateTelemetry(packed) {
  const totalPixels = EPD_WIDTH * EPD_HEIGHT;
  const blackPct = ((packed.blackCount / totalPixels) * 100).toFixed(1);
  const redPct = ((packed.redCount / totalPixels) * 100).toFixed(1);
  const whitePct = ((packed.whiteCount / totalPixels) * 100).toFixed(1);

  els.metricBytes.textContent = `${packed.bytes.length.toLocaleString()} B`;
  els.metricPlanes.textContent = `${PLANE_BYTES.toLocaleString()} / ${PLANE_BYTES.toLocaleString()} B`;
  els.metricMode.textContent = USE_CHUNKED_TRANSFER
    ? `${TOTAL_CHUNKS} chunks × ${CHUNK_SIZE.toLocaleString()} B`
    : "Single MQTT packet";
  els.metricCrc.textContent = `0x${formatHex8(packed.crc32)}`;

  els.barBlack.style.width = `${blackPct}%`;
  els.barRed.style.width = `${redPct}%`;
  els.barWhite.style.width = `${whitePct}%`;
  els.colorStats.textContent = `Black ${blackPct}% · Red ${redPct}% · White ${whitePct}%`;
}

function renderAndPack() {
  let allowRed = true;
  let useDither = false;
  let brightness = 0;
  let contrast = 0;

  if (activeMode === "photo") {
    allowRed = els.paletteMode.value === "bwr";
    useDither = Boolean(loadedImage) && els.ditherToggle.checked;
    brightness = loadedImage ? Number(els.brightness.value) : 0;
    contrast = loadedImage ? Number(els.contrast.value) : 0;
    drawPhotoToStaging(stagingCtx);
  } else {
    // Preserve pure crisp red/black/white text without fuzzy dithering dots
    allowRed = els.textColor.value === "red" || els.bgColor.value === "red" || els.borderToggle.checked;
    useDither = false;
    drawTextToStaging(stagingCtx);
  }

  const palette = allowRed ? PALETTE_BWR : PALETTE_BW;
  const imgData = stagingCtx.getImageData(0, 0, EPD_WIDTH, EPD_HEIGHT);
  quantizeImageData(imgData, palette, useDither, brightness, contrast);
  epdCtx.putImageData(imgData, 0, 0);

  // Unified packing pipeline reads straight from the visible 880x528 canvas
  currentPacked = packFrameFromCanvas(epdCtx, allowRed);
  updateTelemetry(currentPacked);
}

// ============================================================================
// PHOTO LOADING (AUTO EXIF ORIENTATION WITH FALLBACK)
// ============================================================================
async function loadImageFile(file) {
  if (!file || !file.type.startsWith("image/")) {
    setFeedback("Please select a valid image file (JPG, PNG, WebP, or GIF).", "err");
    return;
  }

  try {
    if (loadedImage && typeof loadedImage.close === "function") {
      loadedImage.close();
    }

    if (typeof window.createImageBitmap === "function") {
      try {
        const bitmap = await window.createImageBitmap(file, { imageOrientation: "from-image" });
        loadedImage = bitmap;
        loadedImageWidth = bitmap.width;
        loadedImageHeight = bitmap.height;
      } catch {
        const bitmap = await window.createImageBitmap(file);
        loadedImage = bitmap;
        loadedImageWidth = bitmap.width;
        loadedImageHeight = bitmap.height;
      }
    } else {
      const url = URL.createObjectURL(file);
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("Could not decode image"));
        el.src = url;
      });
      URL.revokeObjectURL(url);
      loadedImage = img;
      loadedImageWidth = img.naturalWidth;
      loadedImageHeight = img.naturalHeight;
    }

    const sizeKb = (file.size / 1024).toFixed(1);
    els.photoMeta.textContent = `Loaded: ${file.name} (${loadedImageWidth} × ${loadedImageHeight} px, ${sizeKb} KB)`;
    renderAndPack();
    setFeedback("Photo ready to send.", "");
  } catch (err) {
    console.error("Failed to load image:", err);
    setFeedback(`Could not load image: ${err.message}`, "err");
  }
}

// ============================================================================
// UI HELPERS
// ============================================================================
function setBrokerStatus(state, text) {
  els.brokerBadge.className = `status-pill status-${state}`;
  els.brokerStatusText.textContent = text;
}

function setDeviceStatus(state, text) {
  els.deviceBadge.className = `status-pill status-${state}`;
  els.deviceStatusText.textContent = text;
}

function setFeedback(text, kind) {
  els.sendFeedback.textContent = text;
  els.sendFeedback.className = kind ? `feedback is-${kind}` : "feedback";
}

function updateButtons() {
  els.sendBtn.disabled = !isConnected || isSending || !currentPacked;
  els.clearRetainedBtn.disabled = !isConnected || isSending;
}

function syncFitControls() {
  const isContain = els.fitMode.value === "contain";
  els.containBgField.hidden = !isContain;
  els.containScaleField.hidden = !isContain;
  els.containScaleOut.textContent = `${els.containScale.value}%`;
  els.brightnessOut.textContent = els.brightness.value;
  els.contrastOut.textContent = els.contrast.value;
  els.fontSizeOut.textContent = `${els.fontSize.value}px`;
}

function selectTab(mode) {
  activeMode = mode;
  const isPhoto = mode === "photo";
  els.tabPhoto.setAttribute("aria-selected", String(isPhoto));
  els.tabText.setAttribute("aria-selected", String(!isPhoto));
  els.tabPhoto.tabIndex = isPhoto ? 0 : -1;
  els.tabText.tabIndex = isPhoto ? -1 : 0;
  els.panelPhoto.hidden = !isPhoto;
  els.panelText.hidden = isPhoto;
  renderAndPack();
}

// ============================================================================
// MQTT (SECURE WEBSOCKETS + SMART CHUNKED TRANSFER)
// ============================================================================
function publishAsync(topic, payload, options) {
  return new Promise((resolve, reject) => {
    mqttClient.publish(topic, payload, options, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

function initMqtt() {
  els.detailBroker.textContent = MQTT_BROKER_URL;
  els.detailTopic.textContent = BASE_TOPIC;
  els.detailClientId.textContent = clientId;
  els.retainToggle.checked = DEFAULT_RETAIN;

  if (typeof window.mqtt === "undefined") {
    setBrokerStatus("error", "MQTT.js failed to load");
    setFeedback("Could not load MQTT.js from CDN. Check internet access or ad blockers.", "err");
    return;
  }

  setBrokerStatus("connecting", "Connecting to broker…");
  mqttClient = window.mqtt.connect(MQTT_BROKER_URL, {
    clientId,
    clean: true,
    connectTimeout: 10000,
    reconnectPeriod: 3000,
    keepalive: 30,
  });

  mqttClient.on("connect", () => {
    isConnected = true;
    setBrokerStatus("connected", "Broker connected (WSS)");
    setFeedback("Connected! Ready to send to your e-paper display.", "");
    updateButtons();

    mqttClient.subscribe(TOPIC_STATUS, { qos: 0 }, (err) => {
      if (err) {
        console.warn("Failed to subscribe to status topic:", err);
      }
    });
  });

  mqttClient.on("reconnect", () => {
    isConnected = false;
    setBrokerStatus("connecting", "Reconnecting to broker…");
    updateButtons();
  });

  mqttClient.on("close", () => {
    isConnected = false;
    if (els.brokerBadge.className.includes("status-connected")) {
      setBrokerStatus("disconnected", "Broker disconnected");
    }
    updateButtons();
  });

  mqttClient.on("offline", () => {
    isConnected = false;
    setBrokerStatus("disconnected", "Broker offline");
    updateButtons();
  });

  mqttClient.on("error", (err) => {
    console.error("MQTT error:", err);
    setBrokerStatus("error", "Broker connection error");
    setFeedback(`MQTT error: ${err.message || "connection failed"}`, "err");
    updateButtons();
  });

  mqttClient.on("message", (topic, payload) => {
    if (topic !== TOPIC_STATUS) return;
    const msg = new TextDecoder().decode(payload).trim();
    if (msg === "online") {
      setDeviceStatus("connected", "ESP32: online");
    } else if (msg === "offline") {
      setDeviceStatus("disconnected", "ESP32: offline");
    } else if (msg.startsWith("refreshing")) {
      setDeviceStatus("connecting", "ESP32: refreshing (~22s)…");
    } else if (msg.startsWith("ready:")) {
      setDeviceStatus("connected", `ESP32: updated (${msg.slice(6)})`);
    } else if (msg.length > 0) {
      setDeviceStatus("unknown", `ESP32: ${msg}`);
    }
  });
}

async function sendCurrentFrame() {
  if (!isConnected || isSending || !currentPacked) return;

  isSending = true;
  updateButtons();
  els.progressWrap.hidden = false;

  const retain = els.retainToggle.checked;
  const frameBytes = currentPacked.bytes;
  const crcHex = formatHex8(currentPacked.crc32);
  const frameId = randomNonZeroUint32();
  const idHex = formatHex8(frameId);

  try {
    if (!USE_CHUNKED_TRANSFER) {
      // Single-packet mode (used automatically if display frame <= SINGLE_PACKET_MAX_BYTES)
      els.uploadProgress.max = 1;
      els.uploadProgress.value = 0;
      els.progressLabel.textContent = `Sending single frame (${frameBytes.length.toLocaleString()} bytes)…`;
      await publishAsync(BASE_TOPIC, frameBytes, { qos: 0, retain });
      els.uploadProgress.value = 1;
      els.progressLabel.textContent = "Sent 1/1 packet.";
      setFeedback(`Sent ${frameBytes.length.toLocaleString()} bytes in 1 packet (CRC 0x${crcHex}).`, "ok");
    } else {
      // Chunked transfer mode (required for 880x528 3-color = 116,160 bytes)
      const meta =
        `id=${idHex};w=${EPD_WIDTH};h=${EPD_HEIGHT};bytes=${FRAME_BYTES};` +
        `chunk=${CHUNK_SIZE};chunks=${TOTAL_CHUNKS};crc=${crcHex}`;

      els.uploadProgress.max = TOTAL_CHUNKS + 2;
      els.uploadProgress.value = 0;
      els.progressLabel.textContent = `Sending transfer header (frame 0x${idHex})…`;

      await publishAsync(TOPIC_START, meta, { qos: 0, retain });
      els.uploadProgress.value = 1;
      await sleep(CHUNK_DELAY_MS);

      for (let i = 0; i < TOTAL_CHUNKS; i++) {
        const start = i * CHUNK_SIZE;
        const end = Math.min(start + CHUNK_SIZE, FRAME_BYTES);
        const slice = frameBytes.subarray(start, end);
        const packet = buildChunkPacket(frameId, i, TOTAL_CHUNKS, FRAME_BYTES, slice);
        const chunkTopic = `${TOPIC_CHUNK_PREFIX}/${String(i).padStart(2, "0")}`;

        els.progressLabel.textContent = `Sending chunk ${i + 1}/${TOTAL_CHUNKS} (${end.toLocaleString()} / ${FRAME_BYTES.toLocaleString()} B)…`;
        await publishAsync(chunkTopic, packet, { qos: 0, retain });
        els.uploadProgress.value = i + 2;
        await sleep(CHUNK_DELAY_MS);
      }

      els.progressLabel.textContent = "Finalizing frame (CRC verification)…";
      await publishAsync(TOPIC_END, meta, { qos: 0, retain });
      els.uploadProgress.value = TOTAL_CHUNKS + 2;
      els.progressLabel.textContent = `Done! Sent ${FRAME_BYTES.toLocaleString()} B in ${TOTAL_CHUNKS} chunks.`;

      const retainNote = retain ? " (retained)" : " (non-retained)";
      setFeedback(
        `Uploaded frame 0x${idHex}${retainNote} — ${FRAME_BYTES.toLocaleString()} bytes, CRC 0x${crcHex}. E-paper refresh takes ~22s.`,
        "ok"
      );
    }
  } catch (err) {
    console.error("Upload failed:", err);
    setFeedback(`Send failed: ${err.message || err}`, "err");
  } finally {
    isSending = false;
    updateButtons();
  }
}

async function clearRetainedFrame() {
  if (!isConnected || isSending) return;
  isSending = true;
  updateButtons();
  try {
    if (!USE_CHUNKED_TRANSFER) {
      await publishAsync(BASE_TOPIC, new Uint8Array(0), { qos: 0, retain: true });
    } else {
      await publishAsync(TOPIC_START, new Uint8Array(0), { qos: 0, retain: true });
      for (let i = 0; i < TOTAL_CHUNKS; i++) {
        const chunkTopic = `${TOPIC_CHUNK_PREFIX}/${String(i).padStart(2, "0")}`;
        await publishAsync(chunkTopic, new Uint8Array(0), { qos: 0, retain: true });
      }
      await publishAsync(TOPIC_END, new Uint8Array(0), { qos: 0, retain: true });
    }
    setFeedback("Cleared retained frame messages on the broker.", "ok");
  } catch (err) {
    console.error("Failed to clear retained messages:", err);
    setFeedback(`Could not clear retained messages: ${err.message}`, "err");
  } finally {
    isSending = false;
    updateButtons();
  }
}

// ============================================================================
// EVENT LISTENERS
// ============================================================================
els.tabPhoto.addEventListener("click", () => selectTab("photo"));
els.tabText.addEventListener("click", () => selectTab("text"));

// Keyboard navigation for tablist (Left/Right arrows, Home/End)
[els.tabPhoto, els.tabText].forEach((tab) => {
  tab.addEventListener("keydown", (e) => {
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      const next = tab === els.tabPhoto ? els.tabText : els.tabPhoto;
      next.focus();
      next.click();
    } else if (e.key === "Home") {
      e.preventDefault();
      els.tabPhoto.focus();
      els.tabPhoto.click();
    } else if (e.key === "End") {
      e.preventDefault();
      els.tabText.focus();
      els.tabText.click();
    }
  });
});

els.photoInput.addEventListener("change", () => {
  if (els.photoInput.files && els.photoInput.files[0]) {
    loadImageFile(els.photoInput.files[0]);
  }
});

["dragenter", "dragover"].forEach((evt) => {
  els.dropZone.addEventListener(evt, (e) => {
    e.preventDefault();
    els.dropZone.classList.add("drag-over");
  });
});

["dragleave", "drop"].forEach((evt) => {
  els.dropZone.addEventListener(evt, (e) => {
    e.preventDefault();
    els.dropZone.classList.remove("drag-over");
  });
});

els.dropZone.addEventListener("drop", (e) => {
  const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (file) {
    loadImageFile(file);
  }
});

// Photo control updates
[
  els.paletteMode,
  els.fitMode,
  els.containBg,
  els.containScale,
  els.brightness,
  els.contrast,
  els.ditherToggle,
].forEach((el) => {
  el.addEventListener("input", () => {
    syncFitControls();
    scheduleRender();
  });
});

// Text control updates
[
  els.textInput,
  els.fontSize,
  els.textAlign,
  els.textColor,
  els.bgColor,
  els.boldToggle,
  els.borderToggle,
].forEach((el) => {
  el.addEventListener("input", () => {
    syncFitControls();
    scheduleRender();
  });
});

els.sendBtn.addEventListener("click", sendCurrentFrame);
els.clearRetainedBtn.addEventListener("click", clearRetainedFrame);

els.copyTopicBtn.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(BASE_TOPIC);
    els.copyTopicBtn.textContent = "Copied!";
    setTimeout(() => {
      els.copyTopicBtn.textContent = "Copy";
    }, 1500);
  } catch {
    setFeedback(`Copy failed — base topic is: ${BASE_TOPIC}`, "");
  }
});

// Boot
syncFitControls();
renderAndPack();
initMqtt();
