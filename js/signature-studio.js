// ===== SIGNATURE STUDIO =====
// One reusable editor for every signature / stamp / seal slot in the CMS.
// Inputs: upload (scan), camera/photo, or draw on a touch screen.
// Output: a high-resolution, transparent PNG data URL plus optional placement
// settings. Everything runs in the browser - no upload to an external service.
(function () {
    'use strict';

    const MAX_SOURCE_SIDE = 1800;
    const MAX_OUTPUT_SIDE = 1600;
    const MIN_OUTPUT_HEIGHT = 150;
    let _openModal = null;

    function make(tag, cls, html) {
        const node = document.createElement(tag);
        if (cls) node.className = cls;
        if (html != null) node.innerHTML = html;
        return node;
    }

    function notify(message, type) {
        try {
            if (typeof window.showToast === 'function') { window.showToast(message, { type: type || 'info' }); return; }
        } catch (e) {}
        try { alert(message); } catch (e) {}
    }

    function cloneCanvas(src) {
        const out = document.createElement('canvas');
        out.width = src.width;
        out.height = src.height;
        out.getContext('2d').drawImage(src, 0, 0);
        return out;
    }

    function median(values) {
        if (!values.length) return 0;
        const sorted = values.slice().sort((a, b) => a - b);
        const mid = Math.floor(sorted.length / 2);
        return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    }

    // Estimate the paper / backdrop colour from a border strip. Used by the
    // background removal pass; scans and phone photos usually have a uniform
    // white or off-white border.
    function sampleBackground(ctx, w, h) {
        const data = ctx.getImageData(0, 0, w, h).data;
        const rs = [], gs = [], bs = [];
        const step = Math.max(1, Math.floor(Math.min(w, h) / 60));
        function add(x, y) {
            const i = (y * w + x) * 4;
            rs.push(data[i]); gs.push(data[i + 1]); bs.push(data[i + 2]);
        }
        for (let x = 0; x < w; x += step) { add(x, 0); add(x, h - 1); }
        for (let y = 0; y < h; y += step) { add(0, y); add(w - 1, y); }
        return [median(rs), median(gs), median(bs)];
    }

    // Make the paper transparent. A simple colour-distance threshold alone
    // erases the white holes inside letters such as "o", "e" and "a", so only
    // background pixels CONNECTED to the image border are fully removed.
    function removeBackground(src, tolerance, density) {
        const out = cloneCanvas(src);
        const ctx = out.getContext('2d', { willReadFrequently: true });
        const w = out.width, h = out.height;
        const img = ctx.getImageData(0, 0, w, h);
        const d = img.data;
        const bg = sampleBackground(ctx, w, h);
        const dist = new Uint8Array(w * h);
        const tol = Math.max(4, tolerance);
        const floodLimit = Math.min(255, tol * 1.35);

        for (let i = 0, p = 0; i < dist.length; i++, p += 4) {
            const dr = Math.abs(d[p] - bg[0]);
            const dg = Math.abs(d[p + 1] - bg[1]);
            const db = Math.abs(d[p + 2] - bg[2]);
            dist[i] = Math.max(dr, dg, db);
        }

        // Flood fill from every border pixel that looks like background.
        const seen = new Uint8Array(w * h);
        const queue = new Int32Array(w * h);
        let head = 0, tail = 0;
        function seed(x, y) {
            const i = y * w + x;
            if (!seen[i] && dist[i] <= floodLimit) { seen[i] = 1; queue[tail++] = i; }
        }
        for (let x = 0; x < w; x++) { seed(x, 0); seed(x, h - 1); }
        for (let y = 0; y < h; y++) { seed(0, y); seed(w - 1, y); }
        while (head < tail) {
            const i = queue[head++];
            const x = i % w;
            const y = (i / w) | 0;
            if (x > 0) seed(x - 1, y);
            if (x < w - 1) seed(x + 1, y);
            if (y > 0) seed(x, y - 1);
            if (y < h - 1) seed(x, y + 1);
        }

        const low = tol * 0.45;
        const high = tol * 1.3;
        const darken = Math.max(0, Math.min(0.9, density || 0)) * 0.75;
        for (let i = 0, p = 0; i < dist.length; i++, p += 4) {
            let a;
            if (seen[i]) a = 0;
            else if (dist[i] <= low) a = 0;
            else if (dist[i] >= high) a = 255;
            else a = Math.round(255 * (dist[i] - low) / (high - low));
            d[p + 3] = a;
            if (a && darken) {
                const k = 1 - darken;
                d[p] = Math.round(d[p] * k);
                d[p + 1] = Math.round(d[p + 1] * k);
                d[p + 2] = Math.round(d[p + 2] * k);
            }
        }
        ctx.putImageData(img, 0, 0);
        return out;
    }

    // Find the angle that makes the ink rows most horizontal. Signatures have
    // a strong baseline, which gives a reliable auto-straighten estimate.
    function autoDeskewAngle(src) {
        const scale = Math.min(1, 380 / Math.max(1, src.width));
        const w = Math.max(1, Math.round(src.width * scale));
        const h = Math.max(1, Math.round(src.height * scale));
        const small = document.createElement('canvas');
        small.width = w; small.height = h;
        const ctx = small.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(src, 0, 0, w, h);
        const id = ctx.getImageData(0, 0, w, h).data;
        const mask = new Uint8Array(w * h);
        for (let i = 0, p = 0; i < mask.length; i++, p += 4) mask[i] = id[p + 3] > 90 ? 1 : 0;

        let best = 0, bestScore = -1;
        const cx = w / 2, cy = h / 2;
        for (let deg = -14; deg <= 14; deg += 0.5) {
            const rad = deg * Math.PI / 180;
            const cos = Math.cos(rad), sin = Math.sin(rad);
            const rw = Math.ceil(Math.abs(w * cos) + Math.abs(h * sin));
            const rh = Math.ceil(Math.abs(w * sin) + Math.abs(h * cos));
            const rows = new Float32Array(rh);
            for (let y = 0; y < h; y += 1) {
                for (let x = 0; x < w; x += 2) {
                    if (!mask[y * w + x]) continue;
                    const ny = ((x - cx) * sin + (y - cy) * cos + rh / 2) | 0;
                    if (ny >= 0 && ny < rh) rows[ny] += 1;
                }
            }
            let score = 0;
            for (let i = 0; i < rh; i++) score += rows[i] * rows[i];
            if (score > bestScore) { bestScore = score; best = deg; }
        }
        return best;
    }

    function rotateCanvas(src, deg) {
        if (!deg) return cloneCanvas(src);
        const rad = deg * Math.PI / 180;
        const cos = Math.abs(Math.cos(rad)), sin = Math.abs(Math.sin(rad));
        const w = src.width, h = src.height;
        const out = document.createElement('canvas');
        out.width = Math.ceil(w * cos + h * sin);
        out.height = Math.ceil(w * sin + h * cos);
        const ctx = out.getContext('2d');
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.translate(out.width / 2, out.height / 2);
        ctx.rotate(rad);
        ctx.drawImage(src, -w / 2, -h / 2);
        return out;
    }

    function trimTransparent(src, padding) {
        const w = src.width, h = src.height;
        const ctx = src.getContext('2d', { willReadFrequently: true });
        const d = ctx.getImageData(0, 0, w, h).data;
        let minX = w, minY = h, maxX = -1, maxY = -1;
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                if (d[(y * w + x) * 4 + 3] > 24) {
                    if (x < minX) minX = x;
                    if (x > maxX) maxX = x;
                    if (y < minY) minY = y;
                    if (y > maxY) maxY = y;
                }
            }
        }
        if (maxX < 0) return cloneCanvas(src);
        const pad = Math.max(0, padding | 0);
        const x = Math.max(0, minX - pad);
        const y = Math.max(0, minY - pad);
        const cw = Math.min(w, maxX + 1 + pad) - x;
        const ch = Math.min(h, maxY + 1 + pad) - y;
        if (cw <= 0 || ch <= 0) return cloneCanvas(src);
        const out = document.createElement('canvas');
        out.width = cw; out.height = ch;
        out.getContext('2d').drawImage(src, x, y, cw, ch, 0, 0, cw, ch);
        return out;
    }

    // Upscale small signatures to a print-friendly size and keep the alpha
    // edges crisp after resampling. Output is always PNG, never JPEG.
    function scaleForOutput(src, scale) {
        let w = src.width * scale;
        let h = src.height * scale;
        let k = Math.min(1, MAX_OUTPUT_SIDE / Math.max(w, h));
        w *= k; h *= k;
        if (h < MIN_OUTPUT_HEIGHT) {
            k = MIN_OUTPUT_HEIGHT / h;
            w *= k; h *= k;
            k = Math.min(1, MAX_OUTPUT_SIDE / Math.max(w, h));
            w *= k; h *= k;
        }
        const out = document.createElement('canvas');
        out.width = Math.max(1, Math.round(w));
        out.height = Math.max(1, Math.round(h));
        const ctx = out.getContext('2d', { willReadFrequently: true });
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(src, 0, 0, out.width, out.height);
        const img = ctx.getImageData(0, 0, out.width, out.height);
        const d = img.data;
        for (let i = 3; i < d.length; i += 4) {
            d[i] = d[i] < 24 ? 0 : (d[i] > 240 ? 255 : d[i]);
        }
        ctx.putImageData(img, 0, 0);
        return out;
    }

    function cropSource(src, crop) {
        const c = crop || { x: 0, y: 0, w: src.width, h: src.height };
        const out = document.createElement('canvas');
        out.width = Math.max(1, Math.round(c.w));
        out.height = Math.max(1, Math.round(c.h));
        out.getContext('2d').drawImage(src, c.x, c.y, c.w, c.h, 0, 0, out.width, out.height);
        return out;
    }

    function drawStroke(ctx, stroke, dpr) {
        if (!stroke || !stroke.points.length) return;
        const pts = stroke.points;
        ctx.strokeStyle = stroke.color || '#111111';
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.lineWidth = Math.max(1.4, (stroke.width || 2.4) * dpr);
        ctx.beginPath();
        if (pts.length === 1) {
            ctx.arc(pts[0].x, pts[0].y, ctx.lineWidth / 2, 0, Math.PI * 2);
            ctx.fillStyle = ctx.strokeStyle;
            ctx.fill();
            return;
        }
        ctx.moveTo(pts[0].x, pts[0].y);
        for (let i = 1; i < pts.length - 1; i++) {
            const mx = (pts[i].x + pts[i + 1].x) / 2;
            const my = (pts[i].y + pts[i + 1].y) / 2;
            ctx.quadraticCurveTo(pts[i].x, pts[i].y, mx, my);
        }
        const last = pts[pts.length - 1];
        ctx.lineTo(last.x, last.y);
        ctx.stroke();
    }

    function open(options) {
        if (_openModal) {
            notify('Close the open signature editor first.');
            return Promise.resolve(null);
        }
        const opts = options || {};
        const isMark = opts.kind === 'stamp' || opts.kind === 'seal';
        const state = {
            opts: opts,
            source: null,
            crop: null,
            output: null,
            outputUrl: null,
            autoAngle: null,
            autoDeskew: !isMark,
            removeBg: !isMark,
            tolerance: 34,
            density: isMark ? 0 : 0.35,
            padding: 6,
            scale: 1,
            rotation: 0,
            placement: Object.assign({ x: 0, y: 0, scale: 100, rotation: 0 }, opts.placement || {}),
            tab: 'upload',
            drag: null,
            strokes: [],
            currentStroke: null,
            drawing: false,
            drawDpr: 2,
            initialUrl: opts.initialDataUrl || null
        };

        return new Promise(function (resolve) {
            const backdrop = make('div', 'ss-backdrop');
            backdrop.setAttribute('role', 'dialog');
            backdrop.setAttribute('aria-modal', 'true');
            const modal = make('div', 'ss-modal');
            const header = make('div', 'ss-header');
            header.innerHTML = '<div><h3>✍️ Signature Studio' + (opts.label ? ' — ' + escapeText(opts.label) : '') + '</h3>' +
                '<div class="ss-sub">Scan, draw or photograph a signature. Output is always a sharp transparent PNG.</div></div>';
            const closeBtn = make('button', 'ss-close', '&times;');
            closeBtn.type = 'button';
            closeBtn.title = 'Cancel';
            header.appendChild(closeBtn);
            modal.appendChild(header);

            const tabs = make('div', 'ss-tabs');
            const tabsDef = [
                ['upload', '📄 Upload / Scan'],
                ['draw', '✍️ Draw (touch / mouse)'],
                ['camera', '📷 Camera / Photo']
            ];
            if (opts.allowPlacement !== false) tabsDef.push(['placement', '🎯 Fine-tune position']);
            tabsDef.forEach(function (t) {
                const b = make('button', 'ss-tab' + (t[0] === 'upload' ? ' active' : ''), t[1]);
                b.type = 'button';
                b.dataset.tab = t[0];
                tabs.appendChild(b);
            });
            modal.appendChild(tabs);

            const body = make('div', 'ss-body');
            const panes = {};
            ['upload', 'draw', 'camera', 'placement'].forEach(function (name) {
                const pane = make('div', 'ss-pane' + (name === 'upload' ? ' active' : ''));
                pane.dataset.pane = name;
                panes[name] = pane;
                body.appendChild(pane);
            });

            panes.upload.innerHTML =
                '<div class="ss-drop">' +
                '<div class="ss-drop-icon">🖼️</div>' +
                '<div>Pick a scanned signature, or drop an image here.</div>' +
                '<input type="file" class="ss-file" accept="image/*">' +
                '<div class="ss-hint">White / plain paper backgrounds are removed automatically. Use the controls below for fine adjustment.</div>' +
                '</div>';
            panes.camera.innerHTML =
                '<div class="ss-drop">' +
                '<div class="ss-drop-icon">📷</div>' +
                '<div>Take a clear photo of the signature on plain paper.</div>' +
                '<input type="file" class="ss-file ss-camera" accept="image/*" capture="environment">' +
                '<div class="ss-hint">On a phone this opens the camera. On a desktop it opens the file picker. Good lighting and a dark pen give the cleanest result.</div>' +
                '</div>';
            panes.draw.innerHTML =
                '<div class="ss-draw-wrap"><canvas class="ss-draw"></canvas></div>' +
                '<div class="ss-toolbar">' +
                '<button type="button" class="ss-mini" data-action="undo">↩ Undo</button>' +
                '<button type="button" class="ss-mini" data-action="clear">🗑 Clear</button>' +
                '<span class="ss-hint">Draw with a finger, stylus or mouse. The background stays transparent.</span>' +
                '</div>';

            const editor = make('div', 'ss-editor');
            editor.innerHTML =
                '<div class="ss-grid">' +
                '<div><div class="ss-label">Original — drag to crop</div><div class="ss-canvas-wrap"><canvas class="ss-source"></canvas><div class="ss-crop"><i data-handle="nw"></i><i data-handle="n"></i><i data-handle="ne"></i><i data-handle="e"></i><i data-handle="se"></i><i data-handle="s"></i><i data-handle="sw"></i><i data-handle="w"></i></div></div><button type="button" class="ss-mini" data-action="reset-crop">Reset crop</button></div>' +
                '<div><div class="ss-label">Transparent PNG preview</div><div class="ss-canvas-wrap ss-checker"><canvas class="ss-result"></canvas></div><div class="ss-meta"></div></div>' +
                '</div>' +
                '<div class="ss-controls">' +
                '<label class="ss-check"><input type="checkbox" class="ss-remove-bg" checked> Remove background</label>' +
                '<label class="ss-check"><input type="checkbox" class="ss-deskew" checked> Auto straighten</label>' +
                '<label class="ss-slider">Background tolerance <input type="range" class="ss-tolerance" min="5" max="120" value="34"><span class="ss-val ss-tol-val">34</span></label>' +
                '<label class="ss-slider">Rotation <input type="range" class="ss-rotation" min="-45" max="45" step="0.5" value="0"><span class="ss-val ss-rot-val">0°</span></label>' +
                '<label class="ss-slider">Ink darkness <input type="range" class="ss-density" min="0" max="90" value="' + (isMark ? 0 : 35) + '"><span class="ss-val ss-den-val">' + (isMark ? 0 : 35) + '%</span></label>' +
                '<label class="ss-slider">Size <input type="range" class="ss-scale" min="40" max="300" value="100"><span class="ss-val ss-scale-val">100%</span></label>' +
                '<label class="ss-slider">Padding <input type="range" class="ss-padding" min="0" max="40" value="6"><span class="ss-val ss-pad-val">6px</span></label>' +
                '</div>';
            body.appendChild(editor);

            const placementPane = panes.placement;
            placementPane.innerHTML =
                '<div class="ss-place-preview"><div class="ss-place-line"><img class="ss-place-img" alt="Signature placement preview"><div class="ss-place-rule"></div><div class="ss-place-caption">Signature line</div></div></div>' +
                '<div class="ss-controls ss-place-controls">' +
                '<label class="ss-slider">Left / right <input type="range" class="ss-px" min="-80" max="80" value="0"><span class="ss-val ss-px-val">0px</span></label>' +
                '<label class="ss-slider">Up / down <input type="range" class="ss-py" min="-60" max="60" value="0"><span class="ss-val ss-py-val">0px</span></label>' +
                '<label class="ss-slider">Scale <input type="range" class="ss-pscale" min="50" max="220" value="100"><span class="ss-val ss-pscale-val">100%</span></label>' +
                '<label class="ss-slider">Tilt <input type="range" class="ss-prot" min="-30" max="30" step="0.5" value="0"><span class="ss-val ss-prot-val">0°</span></label>' +
                '<button type="button" class="ss-mini" data-action="reset-placement">Reset to default</button>' +
                '</div>' +
                '<div class="ss-hint">This position is saved for this signature role and applied to every generated document that uses it.</div>';

            modal.appendChild(body);
            const footer = make('div', 'ss-footer');
            footer.innerHTML = '<button type="button" class="ss-btn ss-cancel">Cancel</button><button type="button" class="ss-btn ss-apply">Apply signature</button>';
            modal.appendChild(footer);
            backdrop.appendChild(modal);
            document.body.appendChild(backdrop);
            _openModal = backdrop;

            const q = function (sel) { return modal.querySelector(sel); };
            const sourceCanvas = q('.ss-source');
            const resultCanvas = q('.ss-result');
            const cropBox = q('.ss-crop');
            const cropWrap = cropBox.parentElement;
            const meta = q('.ss-meta');
            const drawCanvas = q('.ss-draw');
            const placeImg = q('.ss-place-img');

            function escapeText(s) {
                return String(s).replace(/[&<>"']/g, function (c) {
                    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
                });
            }

            function finish(result) {
                try { document.removeEventListener('keydown', onKey); } catch (e) {}
                if (_openModal === backdrop) _openModal = null;
                try { backdrop.remove(); } catch (e) {}
                resolve(result);
            }
            function onKey(e) { if (e.key === 'Escape') finish(null); }
            document.addEventListener('keydown', onKey);
            closeBtn.addEventListener('click', function () { finish(null); });
            q('.ss-cancel').addEventListener('click', function () { finish(null); });
            backdrop.addEventListener('pointerdown', function (e) { if (e.target === backdrop) finish(null); });

            function applyControls() {
                state.removeBg = !!q('.ss-remove-bg').checked;
                state.autoDeskew = !!q('.ss-deskew').checked;
                state.tolerance = +q('.ss-tolerance').value;
                state.rotation = +q('.ss-rotation').value;
                state.density = +q('.ss-density').value / 100;
                state.scale = +q('.ss-scale').value / 100;
                state.padding = +q('.ss-padding').value;
                q('.ss-tol-val').textContent = state.tolerance;
                q('.ss-rot-val').textContent = state.rotation + '°';
                q('.ss-den-val').textContent = Math.round(state.density * 100) + '%';
                q('.ss-scale-val').textContent = Math.round(state.scale * 100) + '%';
                q('.ss-pad-val').textContent = state.padding + 'px';
                q('.ss-tolerance').disabled = !state.removeBg;
                q('.ss-deskew').disabled = !state.removeBg;
            }

            function buildOutput() {
                if (!state.source) return null;
                let work = cropSource(state.source, state.crop);
                if (state.removeBg) {
                    if (state.autoAngle === null) state.autoAngle = autoDeskewAngle(work);
                    work = removeBackground(work, state.tolerance, state.density);
                    work = trimTransparent(work, state.padding);
                    if (state.autoDeskew && state.autoAngle) work = rotateCanvas(work, state.autoAngle);
                } else {
                    work = trimTransparent(work, state.padding);
                }
                if (state.rotation) work = rotateCanvas(work, state.rotation);
                work = trimTransparent(work, 2);
                return scaleForOutput(work, state.scale);
            }

            function render() {
                applyControls();
                if (!state.source) {
                    sourceCanvas.width = 40; sourceCanvas.height = 30;
                    resultCanvas.width = 40; resultCanvas.height = 30;
                    cropBox.style.display = 'none';
                    meta.textContent = '';
                    return;
                }
                cropBox.style.display = 'block';
                const srcScale = Math.min(1, 560 / state.source.width);
                sourceCanvas.width = Math.max(1, Math.round(state.source.width * srcScale));
                sourceCanvas.height = Math.max(1, Math.round(state.source.height * srcScale));
                const sctx = sourceCanvas.getContext('2d');
                sctx.clearRect(0, 0, sourceCanvas.width, sourceCanvas.height);
                sctx.drawImage(state.source, 0, 0, sourceCanvas.width, sourceCanvas.height);
                syncCropOverlay();

                const out = buildOutput();
                if (!out) return;
                state.output = out;
                try { state.outputUrl = out.toDataURL('image/png'); } catch (e) { state.outputUrl = null; }
                const previewScale = Math.min(1, 560 / out.width, 260 / out.height);
                resultCanvas.width = Math.max(1, Math.round(out.width * previewScale));
                resultCanvas.height = Math.max(1, Math.round(out.height * previewScale));
                const rctx = resultCanvas.getContext('2d');
                rctx.clearRect(0, 0, resultCanvas.width, resultCanvas.height);
                rctx.drawImage(out, 0, 0, resultCanvas.width, resultCanvas.height);
                meta.textContent = out.width + ' × ' + out.height + ' px · transparent PNG' + (state.autoDeskew && state.autoAngle ? ' · straightened ' + state.autoAngle + '°' : '');
                updatePlacementPreview();
            }

            function syncCropOverlay() {
                if (!state.source || !state.crop) return;
                const k = sourceCanvas.clientWidth / sourceCanvas.width;
                cropBox.style.left = (state.crop.x * k) + 'px';
                cropBox.style.top = (state.crop.y * k) + 'px';
                cropBox.style.width = (state.crop.w * k) + 'px';
                cropBox.style.height = (state.crop.h * k) + 'px';
            }

            function setSource(canvas) {
                state.source = canvas;
                state.crop = { x: 0, y: 0, w: canvas.width, h: canvas.height };
                state.autoAngle = null;
                render();
            }

            function loadImageUrl(url) {
                const img = new Image();
                img.onload = function () {
                    const k = Math.min(1, MAX_SOURCE_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
                    const c = document.createElement('canvas');
                    c.width = Math.max(1, Math.round(img.naturalWidth * k));
                    c.height = Math.max(1, Math.round(img.naturalHeight * k));
                    const ctx = c.getContext('2d');
                    ctx.imageSmoothingQuality = 'high';
                    ctx.drawImage(img, 0, 0, c.width, c.height);
                    setSource(c);
                    switchTab('upload');
                };
                img.onerror = function () { notify('Could not read that image.', 'danger'); };
                img.src = url;
            }

            function readFile(file) {
                if (!file) return;
                if (!/^image\//.test(file.type || '')) { notify('Please choose an image file.', 'danger'); return; }
                const reader = new FileReader();
                reader.onload = function (e) { loadImageUrl(String(e.target.result)); };
                reader.onerror = function () { notify('Could not read that file.', 'danger'); };
                reader.readAsDataURL(file);
            }

            function switchTab(name) {
                state.tab = name;
                modal.querySelectorAll('.ss-tab').forEach(function (b) { b.classList.toggle('active', b.dataset.tab === name); });
                modal.querySelectorAll('.ss-pane').forEach(function (p) { p.classList.toggle('active', p.dataset.pane === name); });
                editor.style.display = name === 'placement' ? 'none' : 'block';
                if (name === 'draw') initDraw();
                if (name === 'placement') updatePlacementPreview();
            }

            function initDraw() {
                if (drawCanvas.dataset.ready) return;
                const rect = drawCanvas.getBoundingClientRect();
                const dpr = Math.min(3, Math.max(2, window.devicePixelRatio || 1));
                drawCanvas.width = Math.max(600, Math.round((rect.width || 600) * dpr));
                drawCanvas.height = Math.round((rect.height || 220) * dpr);
                state.drawDpr = dpr;
                drawCanvas.dataset.ready = '1';

                function pos(e) {
                    const r = drawCanvas.getBoundingClientRect();
                    return { x: (e.clientX - r.left) * (drawCanvas.width / r.width), y: (e.clientY - r.top) * (drawCanvas.height / r.height) };
                }
                function redraw() {
                    const ctx = drawCanvas.getContext('2d');
                    ctx.clearRect(0, 0, drawCanvas.width, drawCanvas.height);
                    state.strokes.forEach(function (s) { drawStroke(ctx, s, dpr); });
                    if (state.currentStroke) drawStroke(ctx, state.currentStroke, dpr);
                }
                drawCanvas.addEventListener('pointerdown', function (e) {
                    e.preventDefault();
                    drawCanvas.setPointerCapture(e.pointerId);
                    state.drawing = true;
                    const p = pos(e);
                    p.p = e.pressure && e.pressure > 0 ? e.pressure : 0.5;
                    state.currentStroke = { points: [p], width: 2.4 * (0.75 + p.p * 0.7), color: '#111111' };
                    redraw();
                });
                drawCanvas.addEventListener('pointermove', function (e) {
                    if (!state.drawing || !state.currentStroke) return;
                    e.preventDefault();
                    const p = pos(e);
                    p.p = e.pressure && e.pressure > 0 ? e.pressure : 0.5;
                    state.currentStroke.points.push(p);
                    redraw();
                });
                function endStroke() {
                    if (!state.drawing) return;
                    state.drawing = false;
                    if (state.currentStroke && state.currentStroke.points.length) state.strokes.push(state.currentStroke);
                    state.currentStroke = null;
                    redraw();
                    state.removeBg = false;
                    state.autoDeskew = false;
                    q('.ss-remove-bg').checked = false;
                    q('.ss-deskew').checked = false;
                    setSource(cloneCanvas(drawCanvas));
                }
                drawCanvas.addEventListener('pointerup', endStroke);
                drawCanvas.addEventListener('pointercancel', endStroke);
                modal.addEventListener('click', function (e) {
                    const b = e.target.closest('[data-action]');
                    if (!b || !drawCanvas.contains(b) && b.dataset.action !== 'undo' && b.dataset.action !== 'clear') return;
                    if (b.dataset.action === 'undo') { state.strokes.pop(); redraw(); setSource(cloneCanvas(drawCanvas)); }
                    if (b.dataset.action === 'clear') { state.strokes = []; redraw(); state.source = null; state.crop = null; render(); }
                });
            }

            function cropPoint(e) {
                const r = sourceCanvas.getBoundingClientRect();
                const k = state.source.width / r.width;
                return {
                    x: Math.max(0, Math.min(state.source.width, (e.clientX - r.left) * k)),
                    y: Math.max(0, Math.min(state.source.height, (e.clientY - r.top) * k))
                };
            }
            cropWrap.addEventListener('pointerdown', function (e) {
                if (!state.source) return;
                const handle = e.target.dataset && e.target.dataset.handle;
                const p = cropPoint(e);
                let mode = 'new';
                if (handle) mode = 'resize';
                else if (p.x >= state.crop.x && p.x <= state.crop.x + state.crop.w && p.y >= state.crop.y && p.y <= state.crop.y + state.crop.h) mode = 'move';
                state.drag = { mode: mode, handle: handle, start: p, orig: Object.assign({}, state.crop) };
                cropWrap.setPointerCapture(e.pointerId);
                if (mode === 'new') { state.crop = { x: p.x, y: p.y, w: 0, h: 0 }; syncCropOverlay(); }
                e.preventDefault();
            });
            cropWrap.addEventListener('pointermove', function (e) {
                if (!state.drag || !state.source) return;
                const p = cropPoint(e);
                const dx = p.x - state.drag.start.x;
                const dy = p.y - state.drag.start.y;
                const o = state.drag.orig;
                const W = state.source.width, H = state.source.height;
                if (state.drag.mode === 'new') {
                    state.crop = {
                        x: Math.max(0, Math.min(p.x, o.x)),
                        y: Math.max(0, Math.min(p.y, o.y)),
                        w: Math.abs(p.x - o.x),
                        h: Math.abs(p.y - o.y)
                    };
                } else if (state.drag.mode === 'move') {
                    state.crop = { x: Math.max(0, Math.min(W - o.w, o.x + dx)), y: Math.max(0, Math.min(H - o.h, o.y + dy)), w: o.w, h: o.h };
                } else {
                    const h = state.drag.handle;
                    let x1 = o.x, y1 = o.y, x2 = o.x + o.w, y2 = o.y + o.h;
                    if (h.indexOf('w') >= 0) x1 = Math.max(0, Math.min(x2 - 8, o.x + dx));
                    if (h.indexOf('e') >= 0) x2 = Math.min(W, Math.max(x1 + 8, o.x + o.w + dx));
                    if (h.indexOf('n') >= 0) y1 = Math.max(0, Math.min(y2 - 8, o.y + dy));
                    if (h.indexOf('s') >= 0) y2 = Math.min(H, Math.max(y1 + 8, o.y + o.h + dy));
                    state.crop = { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
                }
                if (state.crop.w < 8 || state.crop.h < 8) return;
                state.autoAngle = null;
                syncCropOverlay();
                render();
            });
            function endCrop() {
                if (!state.drag) return;
                state.drag = null;
                if (state.crop && (state.crop.w < 8 || state.crop.h < 8)) state.crop = { x: 0, y: 0, w: state.source.width, h: state.source.height };
                state.autoAngle = null;
                render();
            }
            cropWrap.addEventListener('pointerup', endCrop);
            cropWrap.addEventListener('pointercancel', endCrop);

            modal.querySelectorAll('.ss-file').forEach(function (input) {
                input.addEventListener('change', function (e) { readFile(e.target.files[0]); e.target.value = ''; });
            });
            panes.upload.addEventListener('dragover', function (e) { e.preventDefault(); panes.upload.classList.add('dragover'); });
            panes.upload.addEventListener('dragleave', function () { panes.upload.classList.remove('dragover'); });
            panes.upload.addEventListener('drop', function (e) {
                e.preventDefault(); panes.upload.classList.remove('dragover');
                readFile(e.dataTransfer.files && e.dataTransfer.files[0]);
            });

            ['.ss-remove-bg', '.ss-deskew', '.ss-tolerance', '.ss-rotation', '.ss-density', '.ss-scale', '.ss-padding'].forEach(function (sel) {
                q(sel).addEventListener('input', function () {
                    if (sel === '.ss-tolerance') state.autoAngle = null;
                    render();
                });
            });
            modal.querySelectorAll('.ss-tab').forEach(function (b) { b.addEventListener('click', function () { switchTab(b.dataset.tab); }); });
            modal.querySelectorAll('[data-action]').forEach(function (b) {
                b.addEventListener('click', function () {
                    if (b.dataset.action === 'reset-crop' && state.source) {
                        state.crop = { x: 0, y: 0, w: state.source.width, h: state.source.height };
                        state.autoAngle = null; render();
                    }
                    if (b.dataset.action === 'reset-placement') {
                        state.placement = { x: 0, y: 0, scale: 100, rotation: 0 };
                        syncPlacementControls(); updatePlacementPreview();
                    }
                });
            });

            function syncPlacementControls() {
                q('.ss-px').value = state.placement.x || 0;
                q('.ss-py').value = state.placement.y || 0;
                q('.ss-pscale').value = state.placement.scale || 100;
                q('.ss-prot').value = state.placement.rotation || 0;
                q('.ss-px-val').textContent = (state.placement.x || 0) + 'px';
                q('.ss-py-val').textContent = (state.placement.y || 0) + 'px';
                q('.ss-pscale-val').textContent = (state.placement.scale || 100) + '%';
                q('.ss-prot-val').textContent = (state.placement.rotation || 0) + '°';
            }
            function updatePlacementPreview() {
                if (!placeImg) return;
                const src = state.outputUrl || state.initialUrl;
                if (src) placeImg.src = src;
                const p = state.placement;
                placeImg.style.transform = 'translate(' + (p.x || 0) + 'px,' + (p.y || 0) + 'px) rotate(' + (p.rotation || 0) + 'deg) scale(' + ((p.scale || 100) / 100) + ')';
            }
            [['.ss-px', 'x', 'px'], ['.ss-py', 'y', 'px'], ['.ss-pscale', 'scale', '%'], ['.ss-prot', 'rotation', '°']].forEach(function (def) {
                q(def[0]).addEventListener('input', function (e) {
                    state.placement[def[1]] = +e.target.value;
                    const val = q(def[0] + '-val');
                    if (val) val.textContent = e.target.value + def[2];
                    updatePlacementPreview();
                });
            });
            syncPlacementControls();

            q('.ss-apply').addEventListener('click', function () {
                if (state.tab === 'placement') {
                    finish({ dataUrl: state.initialUrl, placement: Object.assign({}, state.placement), placementOnly: true });
                    return;
                }
                if (!state.outputUrl) { notify('Choose an image or draw a signature first.', 'warning'); return; }
                finish({ dataUrl: state.outputUrl, placement: Object.assign({}, state.placement), mode: state.tab });
            });

            render();
            if (opts.initialUrl) placeImg.src = opts.initialUrl;
            if (opts.initialFileUrl) loadImageUrl(opts.initialFileUrl);
        });
    }

    window.SignatureStudio = { open: open };
})();
