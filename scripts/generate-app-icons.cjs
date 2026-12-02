// Run with Node after installing apps/desktop dependencies. Electron supplies the Canvas renderer.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { spawnSync } = require('node:child_process');
const { crc32, deflateSync } = require('node:zlib');

const root = path.resolve(__dirname, '..');
const desktop = path.join(root, 'apps/desktop');
const mobile = path.join(root, 'apps/mobile');

// All editions use the same inclined shadow, lensed upper arc and foreground accretion band.
// This function runs inside Chromium and has no access to Node or the filesystem.
function drawIcon(size, variant) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const layer = variant === 'foreground' || variant === 'monochrome';
  const small = size <= 40;
  const g = canvas.getContext('2d', { alpha: variant !== 'ios', willReadFrequently: true });
  g.scale(size / 512, size / 512);

  if (!layer) {
    if (variant === 'round') {
      g.beginPath();
      g.arc(256, 256, 248, 0, Math.PI * 2);
      g.clip();
    } else if (variant !== 'ios') {
      g.beginPath();
      g.roundRect(8, 8, 496, 496, 104);
      g.clip();
    }
    const slate = g.createLinearGradient(88, 0, 421, 512);
    slate.addColorStop(0, '#343338');
    slate.addColorStop(0.37, '#24272C');
    slate.addColorStop(1, '#0D1015');
    g.fillStyle = slate;
    g.fillRect(0, 0, 512, 512);
    const glow = g.createRadialGradient(174, 142, 8, 174, 142, 225);
    glow.addColorStop(0, '#C27D4130');
    glow.addColorStop(1, '#C27D4100');
    g.fillStyle = glow;
    g.fillRect(0, 0, 512, 512);
  }

  g.translate(256, 261);
  // The adaptive layer is a 108dp artboard. The mark stays inside its central safe zone.
  const scale = layer ? 0.65 : 0.94;
  g.scale(scale, scale);
  g.rotate(-12 * Math.PI / 180);
  const mono = variant === 'monochrome';
  const metal = g.createLinearGradient(-226, 26, 213, -44);
  for (const [at, color] of [[0, '#BB7042'], [0.19, '#E4A36B'], [0.46, '#FFE3A9'],
    [0.65, '#FFCA8A'], [0.86, '#D98A52'], [1, '#B96E42']]) metal.addColorStop(at, color);
  g.lineCap = 'round';
  function shape(curve, paint) {
    g.fillStyle = mono ? '#FFFFFF' : paint;
    g.fill(new Path2D(curve));
  }
  function filament(curve, color, width) {
    g.strokeStyle = color;
    g.lineWidth = width;
    g.stroke(new Path2D(curve));
  }

  if (!mono) {
    const shadow = g.createLinearGradient(-40, -104, 60, 82);
    shadow.addColorStop(0, '#1F1C1C');
    shadow.addColorStop(0.65, '#0D1015');
    shadow.addColorStop(1, '#18191E');
    shape('M-99 9 A99 99 0 1 1 99 9 A99 99 0 1 1 -99 9Z', shadow);
  }
  // Broader rim and belt than the splash emblem, with a separate optical cut for tiny rasters.
  shape(small
    ? 'M-224 15 C-159 9 -132 2 -109 -49 C-82 -111 -40 -130 4 -129 C59 -128 92 -92 111 -47 C126 -12 159 -3 224 1 C156 23 117 13 92 -30 C67 -76 40 -95 0 -95 C-43 -95 -66 -72 -88 -29 C-117 22 -165 28 -224 15Z'
    : 'M-224 15 C-170 9 -137 11 -114 -36 C-87 -97 -55 -122 -4 -123 C49 -125 85 -96 106 -48 C121 -13 145 -2 224 1 C157 18 123 16 98 -24 C74 -69 45 -98 -3 -98 C-46 -98 -77 -72 -99 -28 C-122 18 -161 24 -224 15Z', metal);
  shape(small
    ? 'M-227 15 C-127 25 51 15 226 0 C147 39 -88 65 -227 15Z'
    : 'M-227 15 C-133 28 53 18 226 0 C153 36 -87 61 -227 15Z', metal);
  shape(small
    ? 'M-119 38 C-83 42 -68 70 -34 81 C8 94 46 82 71 55 C84 41 103 30 123 25 C97 46 93 73 64 95 C31 120 -16 126 -56 104 C-85 88 -94 58 -119 38Z'
    : 'M-119 38 C-85 42 -73 62 -44 77 C-8 96 33 90 61 70 C83 55 93 34 123 25 C89 49 92 70 64 91 C30 116 -16 120 -52 100 C-83 83 -94 55 -119 38Z', metal);
  if (!small && !mono) {
    filament('M-115 -47 C-90 -111 -38 -141 13 -134 C52 -130 83 -112 104 -82', '#D29A6B', 4);
    filament('M-166 35 Q-18 61 155 25', '#D89966', 3);
  }

  if (variant === 'ios') {
    const rgba = g.getImageData(0, 0, size, size).data;
    const rows = [];
    for (let y = 0; y < size; y++) {
      const row = new Uint8Array(1 + size * 3);
      row[0] = 1; // PNG Sub filter for smooth gradients.
      for (let x = 0; x < size; x++) {
        const src = (y * size + x) * 4;
        for (let channel = 0; channel < 3; channel++) {
          row[1 + 3 * x + channel] = rgba[src + channel] - (x ? rgba[src - 4 + channel] : 0);
        }
      }
      rows.push(String.fromCharCode(...row));
    }
    return { rgb: btoa(rows.join('')) };
  }
  const png = canvas.toDataURL('image/png').split(',')[1];
  const pixels = variant === 'desktop' && size < 256 ? Array.from(g.getImageData(0, 0, size, size).data) : undefined;
  return { png, pixels };
}

// Chromium's PNG encoder can emit an alpha channel even on an opaque canvas.
function opaquePng(size, encodedRows) {
  function chunk(name, data) {
    const result = Buffer.alloc(12 + data.length);
    result.writeUInt32BE(data.length);
    result.write(name, 4, 4, 'ascii');
    data.copy(result, 8);
    result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
    return result;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 2; // Truecolor RGB, opaque by construction.
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.from(encodedRows, 'base64'), { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

// DIB frames use bottom-up BGRA followed by a one-bit AND mask, padded to whole DWORDs.
function dibFrame(size, rgba) {
  const maskStride = Math.ceil(size / 32) * 4;
  const maskStart = 40 + 4 * size * size;
  const data = Buffer.alloc(maskStart + maskStride * size);
  data.writeUInt32LE(40, 0);
  data.writeInt32LE(size, 4);
  data.writeInt32LE(size * 2, 8);
  data.writeUInt16LE(1, 12);
  data.writeUInt16LE(32, 14);
  data.writeUInt32LE(4 * size * size, 20);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const src = (y * size + x) * 4;
      const row = size - 1 - y;
      const dst = 40 + (row * size + x) * 4;
      data[dst] = rgba[src + 2];
      data[dst + 1] = rgba[src + 1];
      data[dst + 2] = rgba[src];
      data[dst + 3] = rgba[src + 3];
      if (!rgba[src + 3]) data[maskStart + row * maskStride + (x >> 3)] |= 0x80 >> (x % 8);
    }
  }
  return data;
}

function writeIconGroup(filename, frames) {
  const header = Buffer.alloc(6 + 16 * frames.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(frames.length, 4);
  let offset = header.length;
  frames.forEach(({ size, data }, index) => {
    const pos = 6 + 16 * index;
    header[pos] = header[pos + 1] = size === 256 ? 0 : size;
    header.writeUInt16LE(1, pos + 4);
    header.writeUInt16LE(32, pos + 6);
    header.writeUInt32LE(data.length, pos + 8);
    header.writeUInt32LE(offset, pos + 12);
    offset += data.length;
  });
  fs.writeFileSync(filename, Buffer.concat([header, ...frames.map(frame => frame.data)]));
}

async function generate() {
  const { app, BrowserWindow } = require('electron');
  app.setPath('userData', path.join(os.tmpdir(), 'black-hole-im-icon-renderer'));
  app.disableHardwareAcceleration();
  await app.whenReady();
  const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
  await window.loadURL('about:blank');
  const render = (size, variant) => window.webContents.executeJavaScript(
    '(' + drawIcon.toString() + ')(' + size + ',' + JSON.stringify(variant) + ')');
  async function png(filename, size, variant) {
    const result = await render(size, variant);
    const bytes = variant === 'ios' ? opaquePng(size, result.rgb) : Buffer.from(result.png, 'base64');
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, bytes);
  }
  try {
    const catalog = path.join(mobile, 'ios/Runner/Assets.xcassets/AppIcon.appiconset');
    const { images } = JSON.parse(fs.readFileSync(path.join(catalog, 'Contents.json'), 'utf8'));
    const rendered = new Set();
    for (const { filename, size, scale } of images) {
      if (rendered.has(filename)) continue;
      await png(path.join(catalog, filename), parseFloat(size) * parseFloat(scale), 'ios');
      rendered.add(filename);
    }
    const res = path.join(mobile, 'android/app/src/main/res');
    for (const [density, size] of Object.entries({ mdpi: 48, hdpi: 72, xhdpi: 96, xxhdpi: 144, xxxhdpi: 192 })) {
      const folder = path.join(res, 'mipmap-' + density);
      await png(path.join(folder, 'ic_launcher.png'), size, 'legacy');
      await png(path.join(folder, 'ic_launcher_round.png'), size, 'round');
    }
    await png(path.join(res, 'drawable-xxxhdpi/launcher_foreground.png'), 432, 'foreground');
    await png(path.join(res, 'drawable-xxxhdpi/launcher_monochrome.png'), 432, 'monochrome');
    const frames = [];
    for (const size of [16, 20, 24, 32, 40, 48, 64, 128, 256]) {
      const { png, pixels } = await render(size, 'desktop');
      frames.push({ size, data: pixels ? dibFrame(size, pixels) : Buffer.from(png, 'base64') });
    }
    writeIconGroup(path.join(desktop, 'src/renderer/brand/app-icon.ico'), frames);
  } finally {
    window.destroy();
  }
  app.quit();
}

if (process.versions.electron) {
  generate().catch(error => { console.error(error); require('electron').app.exit(1); });
} else {
  const electron = createRequire(path.join(desktop, 'package.json'))('electron');
  const result = spawnSync(electron, [__filename], { stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
