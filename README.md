# 4:6 Portrait Photo Cropper & Compressor (< 2 MB)

A barebones, dependency-free (zero build step, pure HTML/CSS/JS) client-side web page that lets a user:
1. **Upload any photo** (JPEG, PNG, WebP, AVIF, BMP, GIF, and iPhone **HEIC / HEIF**).
2. **Auto-orient & auto-crop** to a strict **4:6 (2:3) portrait aspect ratio** (centered crop).
3. **Compress strictly under 2 MB** using binary search over JPEG quality (and progressive resolution scaling when high-frequency detail requires it).
4. **Download** the processed 4:6 JPEG immediately — all inside the browser with zero server uploads.

## Live Demo

Hosted via GitHub Pages from the root of this repository (`index.html` + `app.js`).

## How It Handles a 10 MB Sideways HEIC Upload

1. **Container & Format Detection (`HeicTo.isHeic`)**:
   - Inspects the ISO Base Media File Format (`ftyp` box bytes `8..12` for `heic`, `heix`, `mif1`, `msf1`, `hevc`) in addition to MIME type / `.heic` extension, because browsers on Windows/Linux often leave `file.type` empty (`""`) for `.heic` files.
2. **Dual Orientation Reconciliation (`irot` vs. EXIF `0x0112`)**:
   - Smartphone sensors capture raw pixels in landscape (`4032x3024`) and store portrait orientation metadata in two different ways in HEIC files:
     - **HEIF `irot` transformative property box**: `libheif` automatically rotates pixels when `irot` is present.
     - **EXIF `Orientation` tag (`1..8`, typically `6` for 90° CW)**: Some encoders write EXIF orientation without an `irot` box, which `libheif` ignores — leaving the image sideways. Conversely, blindly applying EXIF rotation when `irot` *was* already applied causes a double-rotation bug.
   - Before decoding, the app inspects both the raw header for an `irot` box and reads the EXIF orientation via `exifr`. If `irot` is absent, it applies the exact 2D canvas matrix transform for EXIF orientations `1..8` (`normalizeToUprightCanvas`). Plus, `+90° / -90°` override buttons allow fixing photos taken with screen rotation lock enabled.
3. **Off-Main-Thread WASM Decoding & Memory Bounding**:
   - A 10 MB HEIC from a 48 MP iPhone camera (`8064x6048`) expands to **~195 MB of raw RGBA pixels** (`8064 * 6048 * 4`).
   - Decoding runs inside a **Web Worker** (`heic-to` / `libheif` WASM) so the UI never freezes.
   - The decoded `ImageBitmap` is immediately closed (`bitmap.close()`), intermediate canvases are capped (`<= 2400x3600`, i.e., 4"×6" at 600 DPI print quality) and explicitly zeroed (`canvas.width = 1; canvas.height = 1`) after encoding to avoid mobile Safari canvas memory limits.
4. **Guaranteed `< 2 MB` Output**:
   - Center-crops to `width / height = 4 / 6` (`2:3`).
   - Evaluates JPEG `quality = 0.92` first; if `blob.size >= 2 MB`, runs a **6-step binary search** on JPEG quality (`0.45..0.92`) targeting `~1.92 MB` (`96%` of `2 MB`). If high-frequency noise still exceeds `2 MB` at `0.45`, steps dimensions down by `20%` and repeats until strictly `< 2,097,152` bytes.

## Local Development

Open `index.html` with any static file server:

```bash
python -m http.server 8080
```

Then visit `http://localhost:8080`.
