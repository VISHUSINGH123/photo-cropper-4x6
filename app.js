(() => {
  'use strict';

  const TARGET_RATIO = 4 / 6; // 2:3 portrait
  const MAX_BYTES = 2 * 1024 * 1024; // Strict 2 MB binary ceiling (2,097,152 bytes)
  const SAFETY_TARGET_BYTES = 1950 * 1000; // 1.95 MB decimal / ~1.86 MiB — strictly < 2 MB under both decimal (2,000,000 B) and binary (2,097,152 B) definitions
  const MAX_OUTPUT_WIDTH = 2400; // 2400x3600 = 4"x6" @ 600 DPI (prevents OOM on 48MP photos)

  const dropzone = document.getElementById('dropzone');
  const fileInput = document.getElementById('fileInput');
  const statusBox = document.getElementById('statusBox');
  const resultCard = document.getElementById('resultCard');
  const previewImg = document.getElementById('previewImg');
  const metaStats = document.getElementById('metaStats');
  const sizeBadge = document.getElementById('sizeBadge');
  const downloadLink = document.getElementById('downloadLink');
  const rotateLeftBtn = document.getElementById('rotateLeftBtn');
  const rotateRightBtn = document.getElementById('rotateRightBtn');

  // State kept in-memory for instant manual +/-90deg rotation overrides
  let activeUprightCanvas = null;
  let activeFileMeta = null;
  let activePreviewUrl = null;
  let extraQuarterTurns = 0;

  function setStatus(message, type = 'info') {
    if (!message) {
      statusBox.className = 'status';
      statusBox.textContent = '';
      return;
    }
    statusBox.className = `status ${type}`;
    statusBox.textContent = message;
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function releaseCanvas(canvas) {
    if (!canvas) return;
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext('2d');
    if (ctx) ctx.clearRect(0, 0, 1, 1);
  }

  function canvasToBlob(canvas, type, quality) {
    return new Promise((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error('Canvas encoding failed.'));
      }, type, quality);
    });
  }

  /**
   * Checks whether an ISO BMFF (HEIC/HEIF) file header contains an `irot`
   * transformative item property box inside its `meta` box.
   * libheif automatically applies `irot`, whereas HEIC files lacking `irot`
   * rely on the EXIF Orientation tag (1..8), which libheif ignores.
   */
  async function heicHasIrotBox(file) {
    try {
      // `meta` box in HEIC files sits in the header (occasionally after mdat, so check start & end)
      const chunkSize = 256 * 1024;
      const slices = [file.slice(0, Math.min(file.size, chunkSize))];
      if (file.size > chunkSize) {
        slices.push(file.slice(Math.max(0, file.size - chunkSize), file.size));
      }

      for (const slice of slices) {
        const bytes = new Uint8Array(await slice.arrayBuffer());
        // Look for valid ISO BMFF box header: [4-byte big-endian size >= 9] + ASCII "irot"
        for (let i = 4; i <= bytes.length - 5; i++) {
          if (
            bytes[i] === 0x69 &&     // 'i'
            bytes[i + 1] === 0x72 && // 'r'
            bytes[i + 2] === 0x6f && // 'o'
            bytes[i + 3] === 0x74    // 't'
          ) {
            const boxSize =
              ((bytes[i - 4] << 24) >>> 0) +
              (bytes[i - 3] << 16) +
              (bytes[i - 2] << 8) +
              bytes[i - 1];
            // Standard `irot` box is exactly 9 bytes (4 size + 4 'irot' + 1 angle byte)
            if (boxSize >= 9 && boxSize <= 16) {
              return true;
            }
          }
        }
      }
    } catch (_) {
      // Fallback gracefully
    }
    return false;
  }

  async function detectHeic(file) {
    const name = (file.name || '').toLowerCase();
    const type = (file.type || '').toLowerCase();
    if (
      type === 'image/heic' ||
      type === 'image/heif' ||
      name.endsWith('.heic') ||
      name.endsWith('.heif')
    ) {
      return true;
    }
    if (window.HeicTo && typeof window.HeicTo.isHeic === 'function') {
      try {
        return await window.HeicTo.isHeic(file);
      } catch (_) {
        return false;
      }
    }
    return false;
  }

  async function readExifOrientation(file) {
    if (!window.exifr || typeof window.exifr.orientation !== 'function') {
      return 1;
    }
    try {
      const val = await window.exifr.orientation(file);
      return typeof val === 'number' && val >= 1 && val <= 8 ? val : 1;
    } catch (_) {
      return 1;
    }
  }

  /**
   * Draws a source ImageBitmap/HTMLImageElement onto a fresh canvas while applying
   * an EXIF orientation transform (1..8) so pixels are normalized upright.
   */
  function normalizeToUprightCanvas(source, orientation = 1) {
    const srcW = source.width || source.naturalWidth;
    const srcH = source.height || source.naturalHeight;
    const swapAxes = orientation >= 5 && orientation <= 8;

    // Pre-cap overly huge dimensions during initial draw to keep memory bounded
    const uprightW = swapAxes ? srcH : srcW;
    const uprightH = swapAxes ? srcW : srcH;
    const maxDim = 4800;
    const scale = Math.min(1, maxDim / Math.max(uprightW, uprightH));

    const drawW = Math.max(1, Math.round(srcW * scale));
    const drawH = Math.max(1, Math.round(srcH * scale));
    const canvasW = swapAxes ? drawH : drawW;
    const canvasH = swapAxes ? drawW : drawH;

    const canvas = document.createElement('canvas');
    canvas.width = canvasW;
    canvas.height = canvasH;
    const ctx = canvas.getContext('2d');

    ctx.save();
    switch (orientation) {
      case 2: // Flip horizontal
        ctx.translate(canvasW, 0);
        ctx.scale(-1, 1);
        break;
      case 3: // Rotate 180°
        ctx.translate(canvasW, canvasH);
        ctx.rotate(Math.PI);
        break;
      case 4: // Flip vertical
        ctx.translate(0, canvasH);
        ctx.scale(1, -1);
        break;
      case 5: // Transpose (flip horizontal + 270° CW)
        ctx.rotate(0.5 * Math.PI);
        ctx.scale(1, -1);
        break;
      case 6: // Rotate 90° CW
        ctx.translate(canvasW, 0);
        ctx.rotate(0.5 * Math.PI);
        break;
      case 7: // Transverse (flip horizontal + 90° CW)
        ctx.translate(canvasW, canvasH);
        ctx.rotate(0.5 * Math.PI);
        ctx.scale(-1, 1);
        break;
      case 8: // Rotate 270° CW (90° CCW)
        ctx.translate(0, canvasH);
        ctx.rotate(-0.5 * Math.PI);
        break;
      default:
        break;
    }

    ctx.drawImage(source, 0, 0, drawW, drawH);
    ctx.restore();
    return canvas;
  }

  function loadHtmlImage(blob) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('Unsupported or corrupted image file.'));
      };
      img.src = url;
    });
  }

  /**
   * Decodes any uploaded photo (including 10+ MB sideways HEIC files) into a
   * normalized upright HTMLCanvasElement.
   */
  async function decodeToUprightCanvas(file) {
    const isHeic = await detectHeic(file);

    // 1. Try native browser decoding first when NOT HEIC (or on Safari if WASM isn't needed)
    if (!isHeic) {
      if (typeof createImageBitmap === 'function') {
        try {
          const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
          const canvas = normalizeToUprightCanvas(bitmap, 1);
          bitmap.close();
          return { canvas, decodedVia: 'Native (EXIF from-image)' };
        } catch (_) {
          // Fallback to <img> element below
        }
      }
      const img = await loadHtmlImage(file);
      // Modern browsers automatically apply EXIF orientation on <img> elements
      const canvas = normalizeToUprightCanvas(img, 1);
      return { canvas, decodedVia: 'Native Image' };
    }

    // 2. HEIC / HEIF Pipeline:
    // Extract EXIF orientation & check for `irot` BEFORE decoding so metadata isn't lost.
    setStatus('Decoding HEIC image in Web Worker (this may take a moment for large files)...', 'info');
    const [exifOrientation, hasIrot] = await Promise.all([
      readExifOrientation(file),
      heicHasIrotBox(file)
    ]);

    // Try WASM libheif worker via HeicTo (works across Chrome, Edge, Firefox, Safari)
    if (window.HeicTo) {
      const bitmap = await window.HeicTo({
        blob: file,
        type: 'bitmap'
      });
      // libheif applies `irot` automatically; only apply EXIF orientation if `irot` was absent
      const manualOrientation = hasIrot ? 1 : exifOrientation;
      const canvas = normalizeToUprightCanvas(bitmap, manualOrientation);
      if (typeof bitmap.close === 'function') bitmap.close();
      return {
        canvas,
        decodedVia: hasIrot
          ? 'HEIC WASM (irot applied)'
          : `HEIC WASM (EXIF orientation ${exifOrientation})`
      };
    }

    // Fallback to native browser decoder (e.g., Safari on macOS/iOS if CDN blocked)
    const img = await loadHtmlImage(file);
    const canvas = normalizeToUprightCanvas(img, 1);
    return { canvas, decodedVia: 'Native HEIC' };
  }

  /**
   * Rotates a canvas by `turns` * 90° clockwise (0, 1, 2, or 3).
   */
  function rotateCanvasQuarterTurns(srcCanvas, turns) {
    const normalizedTurns = ((turns % 4) + 4) % 4;
    if (normalizedTurns === 0) return srcCanvas;

    const sw = srcCanvas.width;
    const sh = srcCanvas.height;
    const swap = normalizedTurns % 2 === 1;

    const out = document.createElement('canvas');
    out.width = swap ? sh : sw;
    out.height = swap ? sw : sh;

    const ctx = out.getContext('2d');
    ctx.save();
    if (normalizedTurns === 1) {
      ctx.translate(out.width, 0);
      ctx.rotate(0.5 * Math.PI);
    } else if (normalizedTurns === 2) {
      ctx.translate(out.width, out.height);
      ctx.rotate(Math.PI);
    } else if (normalizedTurns === 3) {
      ctx.translate(0, out.height);
      ctx.rotate(-0.5 * Math.PI);
    }
    ctx.drawImage(srcCanvas, 0, 0);
    ctx.restore();
    return out;
  }

  /**
   * Center-crops the upright canvas to a strict 4:6 (2:3) portrait aspect ratio,
   * capping resolution at 2400x3600 (600 DPI 4x6 print).
   */
  function cropTo4x6Canvas(srcCanvas, scaleFactor = 1) {
    const srcW = srcCanvas.width;
    const srcH = srcCanvas.height;
    const srcRatio = srcW / srcH;

    let cropX = 0;
    let cropY = 0;
    let cropW = srcW;
    let cropH = srcH;

    if (srcRatio > TARGET_RATIO) {
      // Source is wider than 4:6 (e.g. landscape or 3:4 portrait) -> crop left & right
      cropW = srcH * TARGET_RATIO;
      cropX = (srcW - cropW) / 2;
    } else if (srcRatio < TARGET_RATIO) {
      // Source is taller/narrower than 4:6 (e.g. 9:16 phone screenshot) -> crop top & bottom
      cropH = srcW / TARGET_RATIO;
      cropY = (srcH - cropH) / 2;
    }

    // Target output dimensions: preserve sharpness up to MAX_OUTPUT_WIDTH * scaleFactor
    const maxW = Math.max(400, Math.round(MAX_OUTPUT_WIDTH * scaleFactor));
    const outW = Math.max(2, Math.round(Math.min(cropW, maxW)));
    const outH = Math.max(3, Math.round(outW / TARGET_RATIO)); // Exact 4:6 ratio

    const out = document.createElement('canvas');
    out.width = outW;
    out.height = outH;
    const ctx = out.getContext('2d');

    // Fill white background so transparent PNGs/WebPs encode cleanly to JPEG
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, outW, outH);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    ctx.drawImage(
      srcCanvas,
      cropX,
      cropY,
      cropW,
      cropH,
      0,
      0,
      outW,
      outH
    );

    return out;
  }

  /**
   * Compresses the 4:6 cropped image strictly below 2 MB using binary search on
   * JPEG quality, falling back to resolution downscaling only if needed.
   */
  async function cropAndCompressUnder2MB(orientedCanvas) {
    let scaleFactor = 1.0;

    for (let scaleAttempt = 0; scaleAttempt < 5; scaleAttempt++) {
      const cropped = cropTo4x6Canvas(orientedCanvas, scaleFactor);
      const width = cropped.width;
      const height = cropped.height;

      try {
        // Quick check at high quality (0.92) — most 4:6 JPEGs at <=2400x3600 fit right away
        const highBlob = await canvasToBlob(cropped, 'image/jpeg', 0.92);
        if (highBlob.size <= SAFETY_TARGET_BYTES) {
          return { blob: highBlob, width, height, quality: 0.92 };
        }

        // Check minimum acceptable quality (0.45) at current resolution before binary searching
        const minQ = 0.45;
        const lowBlob = await canvasToBlob(cropped, 'image/jpeg', minQ);

        if (lowBlob.size <= SAFETY_TARGET_BYTES) {
          // Binary search highest quality in [minQ, 0.92] that stays under SAFETY_TARGET_BYTES (< 2 MB)
          let lo = minQ;
          let hi = 0.92;
          let bestBlob = lowBlob;
          let bestQ = minQ;

          for (let iter = 0; iter < 6; iter++) {
            const mid = Number(((lo + hi) / 2).toFixed(3));
            const candidate = await canvasToBlob(cropped, 'image/jpeg', mid);
            if (candidate.size <= SAFETY_TARGET_BYTES) {
              bestBlob = candidate;
              bestQ = mid;
              lo = mid;
            } else {
              hi = mid;
            }
          }

          return { blob: bestBlob, width, height, quality: bestQ };
        }
      } finally {
        releaseCanvas(cropped);
      }

      // Even at quality 0.45 it exceeded 2 MB (e.g. heavy high-frequency noise); step dimensions down 20%
      scaleFactor *= 0.8;
    }

    // Final guaranteed fallback at compact dimensions
    const fallbackCanvas = cropTo4x6Canvas(orientedCanvas, 0.3);
    try {
      const blob = await canvasToBlob(fallbackCanvas, 'image/jpeg', 0.7);
      return {
        blob,
        width: fallbackCanvas.width,
        height: fallbackCanvas.height,
        quality: 0.7
      };
    } finally {
      releaseCanvas(fallbackCanvas);
    }
  }

  async function renderCurrentPipeline() {
    if (!activeUprightCanvas || !activeFileMeta) return;

    rotateLeftBtn.disabled = true;
    rotateRightBtn.disabled = true;
    setStatus('Cropping to 4:6 portrait and compressing under 2 MB...', 'info');

    let rotatedCanvas = null;
    try {
      rotatedCanvas = rotateCanvasQuarterTurns(activeUprightCanvas, extraQuarterTurns);
      const { blob, width, height, quality } = await cropAndCompressUnder2MB(rotatedCanvas);

      if (activePreviewUrl) {
        URL.revokeObjectURL(activePreviewUrl);
      }
      activePreviewUrl = URL.createObjectURL(blob);

      previewImg.src = activePreviewUrl;
      downloadLink.href = activePreviewUrl;

      const baseName = activeFileMeta.name.replace(/\.[^.]+$/, '') || 'photo';
      downloadLink.download = `${baseName}-4x6.jpg`;

      sizeBadge.textContent = `${formatBytes(blob.size)} (< 2 MB)`;
      metaStats.innerHTML = `
        <div><strong>Original:</strong> ${formatBytes(activeFileMeta.size)} (${activeFileMeta.origW}&times;${activeFileMeta.origH})</div>
        <div><strong>Output:</strong> ${formatBytes(blob.size)} (${width}&times;${height})</div>
        <div><strong>Aspect Ratio:</strong> 4:6 Portrait (1 : 1.5)</div>
        <div><strong>JPEG Quality:</strong> ${Math.round(quality * 100)}% &bull; ${activeFileMeta.decodedVia}</div>
      `;

      resultCard.classList.add('visible');
      setStatus('');
    } catch (err) {
      setStatus(err && err.message ? err.message : 'Failed to process photo.', 'error');
    } finally {
      if (rotatedCanvas && rotatedCanvas !== activeUprightCanvas) {
        releaseCanvas(rotatedCanvas);
      }
      rotateLeftBtn.disabled = false;
      rotateRightBtn.disabled = false;
    }
  }

  async function handleFile(file) {
    if (!file) return;

    resultCard.classList.remove('visible');
    setStatus(`Reading "${file.name}" (${formatBytes(file.size)})...`, 'info');

    if (activeUprightCanvas) {
      releaseCanvas(activeUprightCanvas);
      activeUprightCanvas = null;
    }
    extraQuarterTurns = 0;

    try {
      const { canvas, decodedVia } = await decodeToUprightCanvas(file);
      activeUprightCanvas = canvas;
      activeFileMeta = {
        name: file.name || 'photo',
        size: file.size,
        origW: canvas.width,
        origH: canvas.height,
        decodedVia
      };

      await renderCurrentPipeline();
    } catch (err) {
      console.error(err);
      setStatus(
        `Could not process "${file.name}": ${err && err.message ? err.message : String(err)}`,
        'error'
      );
    }
  }

  // File input & Drag-and-drop listeners
  fileInput.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) handleFile(file);
    // Reset value so uploading the same file twice still triggers change
    fileInput.value = '';
  });

  ['dragenter', 'dragover'].forEach((evt) => {
    dropzone.addEventListener(evt, (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropzone.classList.add('dragover');
    });
  });

  ['dragleave', 'drop'].forEach((evt) => {
    dropzone.addEventListener(evt, (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropzone.classList.remove('dragover');
    });
  });

  dropzone.addEventListener('drop', (e) => {
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) handleFile(file);
  });

  rotateLeftBtn.addEventListener('click', () => {
    extraQuarterTurns = (extraQuarterTurns + 3) % 4;
    renderCurrentPipeline();
  });

  rotateRightBtn.addEventListener('click', () => {
    extraQuarterTurns = (extraQuarterTurns + 1) % 4;
    renderCurrentPipeline();
  });
})();
