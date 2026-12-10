'use strict';

const GOOGLE_API_KEY = 'AIzaSyCYA2FT0BULlMVFgfcALFaopPok1xRXvCI';
const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3/files';
const GRID_THUMB_WIDTH = 800;
const LIGHTBOX_THUMB_WIDTH = 2048;
const SNAPSHOT_SCALE = 0.5;

const state = {
    folderId: '',
    folderName: '',
    photos: [],
    cardEls: [],
    isWebOnly: false,
    zipOriginal: null,
    zipWeb: null,
    activeDownloads: new Set(),
    lbOpen: false,
    isShutterAnimating: false,
    lbIndex: 0,
    lbScale: 1,
    lbPanX: 0,
    lbPanY: 0,
    lbLoadToken: 0,
    lbTriggerEl: null,
    lastViewedCard: null,
    scrollLocked: false,
    loadedHiResUrls: new Set(),
    loadingHiResUrls: new Set(),
    lastLayoutWidth: 0
};

const dom = {};
const nameCollator = new Intl.Collator('ru', { numeric: true, sensitivity: 'base' });
const ua = navigator.userAgent || '';
const IS_IOS = /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const IS_GECKO = document.documentElement.classList.contains('is-gecko');
const IS_WEBKIT = document.documentElement.classList.contains('is-webkit') || IS_IOS;
const prefersReducedMotion = () => Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
const isMobileViewport = () => window.innerWidth < 640;

let hapticLabelEl = null;
let sourceSnapshotCanvas = null;
let lbPixelAnimRaf = null;
let lbCurrentPixelProgress = 0;
let lastAppliedLbPixelSize = -1;
let lastAppliedShutterPixelSize = -1;
let hoveredTiltFrame = null;

class DriveApiError extends Error {
    constructor(status, reason, message) {
        super(message || 'Drive API error');
        this.status = status;
        this.reason = reason || '';
    }
}

function initHaptic() {
    const container = document.createElement('div');
    container.setAttribute('aria-hidden', 'true');
    container.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none;overflow:hidden;';

    const input = document.createElement('input');
    input.type = 'checkbox';
    input.id = 'session-haptic-switch';
    input.tabIndex = -1;
    input.setAttribute('aria-hidden', 'true');
    input.setAttribute('switch', '');

    const label = document.createElement('label');
    label.htmlFor = input.id;
    label.setAttribute('aria-hidden', 'true');

    container.appendChild(input);
    container.appendChild(label);
    container.addEventListener('click', (e) => e.stopPropagation());
    document.body.appendChild(container);
    hapticLabelEl = label;
}

function triggerHaptic(ms = 10) {
    try {
        if (typeof navigator.vibrate === 'function') {
            navigator.vibrate(ms);
            return;
        }
        const isCoarse = Boolean(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
        if (hapticLabelEl && (IS_IOS || isCoarse)) {
            hapticLabelEl.click();
        }
    } catch (_) {}
}

function escapeDriveQuery(value) {
    return String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function stripExtension(filename) {
    return String(filename || '').trim().replace(/\.[^.]+$/, '');
}

function formatFileSize(bytes) {
    const num = Number(bytes);
    if (!Number.isFinite(num) || num <= 0) return '';
    const gb = 1024 * 1024 * 1024;
    const mb = 1024 * 1024;
    const kb = 1024;
    if (num >= gb) return `${(num / gb).toFixed(2)} гб`;
    if (num >= mb) return `${(num / mb).toFixed(num >= 100 * mb ? 0 : 1)} мб`;
    if (num >= kb) return `${Math.round(num / kb)} кб`;
    return `${num} б`;
}

function buildDriveDownloadUrl(fileId) {
    return `https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}`;
}

function buildDriveFolderUrl(folderId) {
    return `https://drive.google.com/drive/folders/${encodeURIComponent(folderId)}`;
}

function buildThumbUrl(file, width, fallbackFile) {
    const source = (file && file.thumbnailLink) || (fallbackFile && fallbackFile.thumbnailLink) || '';
    if (source) {
        if (/=[sw]\d+[^/?&]*/i.test(source)) {
            return source.replace(/=[sw]\d+[^/?&]*/i, `=w${width}`);
        }
        return `${source}=w${width}`;
    }
    const id = (file && file.id) || (fallbackFile && fallbackFile.id) || '';
    return `https://lh3.googleusercontent.com/d/${encodeURIComponent(id)}=w${width}`;
}

function getPhotoDimensions(file, fallbackFile) {
    const meta = (file && file.imageMediaMetadata) || (fallbackFile && fallbackFile.imageMediaMetadata);
    if (!meta || !meta.width || !meta.height) {
        return { w: 3, h: 2 };
    }
    let w = Number(meta.width);
    let h = Number(meta.height);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
        return { w: 3, h: 2 };
    }
    const rot = Number(meta.rotation) || 0;
    if (rot === 1 || rot === 3 || rot === 90 || rot === 270) {
        const tmp = w;
        w = h;
        h = tmp;
    }
    return { w, h };
}

async function driveFetchJson(url) {
    const res = await fetch(url);
    if (!res.ok) {
        let reason = '';
        let message = '';
        try {
            const payload = await res.json();
            if (payload && payload.error) {
                message = payload.error.message || '';
                if (Array.isArray(payload.error.errors) && payload.error.errors[0]) {
                    reason = payload.error.errors[0].reason || '';
                }
            }
        } catch (_) {}
        throw new DriveApiError(res.status, reason, message);
    }
    return res.json();
}

async function fetchFolderMetadata(folderId) {
    const params = new URLSearchParams({
        fields: 'id,name,mimeType',
        supportsAllDrives: 'true',
        key: GOOGLE_API_KEY
    });
    const data = await driveFetchJson(`${DRIVE_API_BASE}/${encodeURIComponent(folderId)}?${params.toString()}`);
    if (data.mimeType && data.mimeType !== 'application/vnd.google-apps.folder') {
        throw new DriveApiError(404, 'notFound', 'Not a folder');
    }
    return data;
}

async function fetchAllFolderItems(folderId) {
    const items = [];
    let pageToken = '';
    const q = `'${escapeDriveQuery(folderId)}' in parents and trashed=false`;

    do {
        const params = new URLSearchParams({
            q,
            pageSize: '1000',
            orderBy: 'name',
            fields: 'nextPageToken,files(id,name,mimeType,size,thumbnailLink,imageMediaMetadata)',
            supportsAllDrives: 'true',
            includeItemsFromAllDrives: 'true',
            key: GOOGLE_API_KEY
        });
        if (pageToken) {
            params.set('pageToken', pageToken);
        }
        const data = await driveFetchJson(`${DRIVE_API_BASE}?${params.toString()}`);
        if (Array.isArray(data.files)) {
            items.push(...data.files);
        }
        pageToken = data.nextPageToken || '';
    } while (pageToken);

    return items;
}

function isQuotaError(err) {
    if (!(err instanceof DriveApiError)) return false;
    if (err.status === 429) return true;
    const text = `${err.reason} ${err.message}`.toLowerCase();
    return text.includes('quota') || text.includes('ratelimit') || text.includes('dailylimit') || text.includes('limitexceeded');
}

function matchWebFiles(originals, webFiles) {
    const webByBase = new Map();
    const webEntries = [];

    webFiles.forEach((wf) => {
        const base = stripExtension(wf.name).toLowerCase();
        if (!base) return;
        if (!webByBase.has(base)) {
            webByBase.set(base, wf);
        }
        webEntries.push({ base, file: wf });
    });

    return originals.map((orig) => {
        const base = stripExtension(orig.name).toLowerCase();
        let matchedWeb = null;

        if (base) {
            matchedWeb = webByBase.get(base) || webByBase.get(`inst_${base}`) || null;

            if (!matchedWeb) {
                const suffixUnder = `_${base}`;
                const suffixDash = `-${base}`;
                let bestCandidate = null;
                for (let i = 0; i < webEntries.length; i += 1) {
                    const entry = webEntries[i];
                    if (entry.base.endsWith(suffixUnder) || entry.base.endsWith(suffixDash)) {
                        if (!bestCandidate || entry.base.length < bestCandidate.base.length) {
                            bestCandidate = entry;
                        }
                    }
                }
                if (bestCandidate) {
                    matchedWeb = bestCandidate.file;
                }
            }
        }

        const dims = getPhotoDimensions(orig, matchedWeb);
        const ratio = Math.max(0.5, Math.min(2.5, dims.w / dims.h));
        return {
            id: orig.id,
            name: orig.name,
            baseName: stripExtension(orig.name) || orig.name,
            size: Number(orig.size) || 0,
            dims,
            ratio,
            isWebOnly: false,
            gridThumbUrl: buildThumbUrl(orig, GRID_THUMB_WIDTH, matchedWeb),
            lightboxUrl: buildThumbUrl(orig, LIGHTBOX_THUMB_WIDTH, matchedWeb),
            webFile: matchedWeb
                ? {
                    id: matchedWeb.id,
                    name: matchedWeb.name,
                    size: Number(matchedWeb.size) || 0
                }
                : null
        };
    });
}

function buildWebOnlyPhotos(webFiles) {
    return webFiles.map((wf) => {
        const dims = getPhotoDimensions(wf, null);
        const ratio = Math.max(0.5, Math.min(2.5, dims.w / dims.h));
        return {
            id: wf.id,
            name: wf.name,
            baseName: stripExtension(wf.name) || wf.name,
            size: Number(wf.size) || 0,
            dims,
            ratio,
            isWebOnly: true,
            gridThumbUrl: buildThumbUrl(wf, GRID_THUMB_WIDTH, null),
            lightboxUrl: buildThumbUrl(wf, LIGHTBOX_THUMB_WIDTH, null),
            webFile: {
                id: wf.id,
                name: wf.name,
                size: Number(wf.size) || 0
            }
        };
    });
}

function setVisibleState(mode) {
    dom.stateLoading.classList.toggle('hidden', mode !== 'loading');
    dom.stateError.classList.toggle('hidden', mode !== 'error');
    dom.stateGallery.classList.toggle('hidden', mode !== 'gallery');
    dom.stateLoading.setAttribute('aria-busy', mode === 'loading' ? 'true' : 'false');
}

function showError({ code, title, desc, actions }) {
    if (dom.navCount) dom.navCount.textContent = '';
    dom.errorCode.textContent = code;
    dom.errorTitle.textContent = title;
    dom.errorDesc.textContent = desc;
    dom.errorActions.innerHTML = '';

    actions.forEach((act) => {
        if (act.href) {
            const a = document.createElement('a');
            a.href = act.href;
            a.className = `btn ${act.primary ? 'btn-primary' : 'btn-secondary'}`;
            a.textContent = act.label;
            if (act.external) {
                a.target = '_blank';
                a.rel = 'noopener noreferrer';
            }
            dom.errorActions.appendChild(a);
        } else if (act.onClick) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = `btn ${act.primary ? 'btn-primary' : 'btn-secondary'}`;
            btn.textContent = act.label;
            btn.addEventListener('click', act.onClick);
            dom.errorActions.appendChild(btn);
        }
    });

    setVisibleState('error');
    if (window.__ratnejalThemes) window.__ratnejalThemes.refresh();
}

function updateButtonBusyState(btn, isBusy, idleLabel) {
    if (!btn) return;
    btn.classList.toggle('is-busy', isBusy);
    btn.disabled = isBusy;
    if (isBusy) {
        btn.innerHTML = '<span class="btn-spinner" aria-hidden="true"></span><span>загрузка...</span>';
    } else {
        btn.textContent = idleLabel;
    }
}

function syncButtonsForFileId(fileId) {
    const isBusy = state.activeDownloads.has(fileId);
    const matching = document.querySelectorAll(`[data-file-id="${CSS.escape(fileId)}"]`);
    matching.forEach((btn) => {
        const idleLabel = btn.dataset.idleLabel || btn.textContent;
        updateButtonBusyState(btn, isBusy, idleLabel);
    });
}

function triggerFallbackDownload(fileId) {
    const a = document.createElement('a');
    a.href = buildDriveDownloadUrl(fileId);
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
}

async function downloadDriveFile(fileId, fileName) {
    if (!fileId || state.activeDownloads.has(fileId)) return;
    triggerHaptic(10);

    state.activeDownloads.add(fileId);
    syncButtonsForFileId(fileId);

    const apiUrl = `${DRIVE_API_BASE}/${encodeURIComponent(fileId)}?alt=media&key=${GOOGLE_API_KEY}`;

    try {
        const res = await fetch(apiUrl);
        if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
        }
        const blob = await res.blob();
        const blobUrl = URL.createObjectURL(blob);

        const link = document.createElement('a');
        link.href = blobUrl;
        link.download = fileName || 'photo.jpg';
        link.style.display = 'none';
        document.body.appendChild(link);
        link.click();
        link.remove();

        window.setTimeout(() => {
            URL.revokeObjectURL(blobUrl);
        }, 15000);
    } catch (_) {
        triggerFallbackDownload(fileId);
    } finally {
        state.activeDownloads.delete(fileId);
        syncButtonsForFileId(fileId);
    }
}

function drawImageObjectFitCover(ctx, img, x, y, w, h) {
    const nw = img.naturalWidth || w;
    const nh = img.naturalHeight || h;
    if (!nw || !nh) return;
    const scale = Math.max(w / nw, h / nh);
    const sw = w / scale;
    const sh = h / scale;
    const sx = (nw - sw) * 0.5;
    const sy = (nh - sh) * 0.5;
    try {
        ctx.drawImage(img, sx, sy, sw, sh, x, y, w, h);
    } catch (_) {}
}

function drawWrappedCanvasText(ctx, text, x, y, maxWidth, lineHeight) {
    const paragraphs = String(text || '').split('\n');
    let curY = y;
    for (let p = 0; p < paragraphs.length; p += 1) {
        const lineStr = paragraphs[p].trim();
        if (!lineStr) {
            curY += lineHeight * 0.75;
            continue;
        }
        const words = lineStr.split(/\s+/);
        let line = '';
        for (let n = 0; n < words.length; n += 1) {
            const testLine = line ? `${line} ${words[n]}` : words[n];
            if (ctx.measureText(testLine).width > maxWidth && n > 0) {
                ctx.fillText(line, x, curY);
                line = words[n];
                curY += lineHeight;
            } else {
                line = testLine;
            }
        }
        if (line) {
            ctx.fillText(line, x, curY);
            curY += lineHeight;
        }
    }
}

function captureViewportSnapshot() {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const cw = Math.max(64, Math.round(vw * SNAPSHOT_SCALE));
    const ch = Math.max(64, Math.round(vh * SNAPSHOT_SCALE));
    if (!sourceSnapshotCanvas) {
        sourceSnapshotCanvas = document.createElement('canvas');
    }
    sourceSnapshotCanvas.width = cw;
    sourceSnapshotCanvas.height = ch;

    const ctx = sourceSnapshotCanvas.getContext('2d', { alpha: false });
    if (!ctx) return;
    ctx.save();
    ctx.scale(SNAPSHOT_SCALE, SNAPSHOT_SCALE);
    ctx.fillStyle = window.getComputedStyle(document.body).backgroundColor || '#FFFFFF';
    ctx.fillRect(0, 0, vw, vh);
    if ('letterSpacing' in ctx) {
        ctx.letterSpacing = '0.02em';
    }

    const topNav = document.querySelector('.top-nav');
    if (topNav) {
        const nr = topNav.getBoundingClientRect();
        if (nr.bottom > 0 && nr.top < vh) {
            ctx.strokeStyle = 'rgba(17, 17, 17, 0.08)';
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(nr.left, nr.bottom - 0.5);
            ctx.lineTo(nr.right, nr.bottom - 0.5);
            ctx.stroke();

            const brand = topNav.querySelector('.brand-link');
            if (brand) {
                const br = brand.getBoundingClientRect();
                const bcs = window.getComputedStyle(brand);
                ctx.textAlign = 'left';
                ctx.textBaseline = 'top';
                ctx.fillStyle = bcs.color || '#111111';
                ctx.font = `${bcs.fontWeight} ${bcs.fontSize} ${bcs.fontFamily}`;
                ctx.fillText(brand.innerText.trim(), br.left, br.top);
            }
            if (dom.navCount && dom.navCount.innerText.trim()) {
                const cr = dom.navCount.getBoundingClientRect();
                const ccs = window.getComputedStyle(dom.navCount);
                ctx.textAlign = 'left';
                ctx.textBaseline = 'top';
                ctx.fillStyle = ccs.color || '#737373';
                ctx.font = `${ccs.fontWeight} ${ccs.fontSize} ${ccs.fontFamily}`;
                ctx.fillText(dom.navCount.innerText.trim(), cr.left, cr.top);
            }
        }
    }

    if (dom.stateError && !dom.stateError.classList.contains('hidden')) {
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        [
            { el: dom.errorCode, color: '#737373', wrap: false },
            { el: dom.errorTitle, color: '#111111', wrap: true },
            { el: dom.errorDesc, color: '#525252', wrap: true }
        ].forEach(({ el, color, wrap }) => {
            if (!el || !el.innerText.trim()) return;
            const er = el.getBoundingClientRect();
            if (er.bottom < 0 || er.top > vh) return;
            const ecs = window.getComputedStyle(el);
            ctx.fillStyle = color;
            ctx.font = `${ecs.fontWeight} ${ecs.fontSize} ${ecs.fontFamily}`;
            if (wrap) {
                const lh = parseFloat(ecs.lineHeight) || (parseFloat(ecs.fontSize) * 1.4);
                drawWrappedCanvasText(ctx, el.innerText, er.left, er.top, er.width + 12, lh);
            } else {
                ctx.fillText(el.innerText.trim(), er.left, er.top);
            }
        });

        const errBtns = dom.errorActions ? dom.errorActions.querySelectorAll('.btn') : [];
        errBtns.forEach((btn) => {
            const ar = btn.getBoundingClientRect();
            if (ar.bottom < 0 || ar.top > vh || ar.width <= 0 || ar.height <= 0) return;
            const isPrimary = btn.classList.contains('btn-primary');
            ctx.fillStyle = isPrimary ? '#111111' : '#FFFFFF';
            ctx.fillRect(ar.left, ar.top, ar.width, ar.height);
            ctx.strokeStyle = isPrimary ? '#111111' : 'rgba(17, 17, 17, 0.3)';
            ctx.lineWidth = 1;
            ctx.strokeRect(ar.left + 0.5, ar.top + 0.5, ar.width - 1, ar.height - 1);
        });
    } else if (dom.stateLoading && !dom.stateLoading.classList.contains('hidden')) {
        const skeletons = dom.stateLoading.querySelectorAll('.skeleton-card');
        skeletons.forEach((card) => {
            const sr = card.getBoundingClientRect();
            if (sr.bottom < -20 || sr.top > vh + 20 || sr.width <= 0 || sr.height <= 0) return;
            ctx.fillStyle = '#F4F4F2';
            ctx.fillRect(sr.left, sr.top, sr.width, sr.height);
            ctx.strokeStyle = 'rgba(17, 17, 17, 0.14)';
            ctx.lineWidth = 1;
            ctx.strokeRect(sr.left + 0.5, sr.top + 0.5, sr.width - 1, sr.height - 1);
        });
    } else {
        const frames = dom.photoGrid ? dom.photoGrid.querySelectorAll('.photo-frame') : [];
        frames.forEach((frame) => {
            const r = frame.getBoundingClientRect();
            if (r.bottom < -40 || r.top > vh + 40 || r.width <= 0 || r.height <= 0) return;

            const fcs = window.getComputedStyle(frame);
            ctx.fillStyle = fcs.backgroundColor || '#F4F4F2';
            ctx.fillRect(r.left, r.top, r.width, r.height);

            const img = frame.querySelector('img');
            if (img && img.complete && img.naturalWidth > 0) {
                drawImageObjectFitCover(ctx, img, r.left, r.top, r.width, r.height);
            }

            ctx.strokeStyle = fcs.borderTopColor || 'rgba(17, 17, 17, 0.16)';
            ctx.lineWidth = 1;
            ctx.strokeRect(r.left + 0.5, r.top + 0.5, r.width - 1, r.height - 1);
        });

        const buttons = dom.photoGrid ? dom.photoGrid.querySelectorAll('.dl-btn') : [];
        buttons.forEach((btn) => {
            const br = btn.getBoundingClientRect();
            if (br.bottom < -20 || br.top > vh + 20 || br.width <= 0 || br.height <= 0) return;
            const bcs = window.getComputedStyle(btn);
            ctx.fillStyle = bcs.backgroundColor || '#FFFFFF';
            ctx.fillRect(br.left, br.top, br.width, br.height);
            ctx.strokeStyle = bcs.borderTopColor || 'rgba(17, 17, 17, 0.22)';
            ctx.lineWidth = 1;
            ctx.strokeRect(br.left + 0.5, br.top + 0.5, br.width - 1, br.height - 1);
        });

        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';

        if (dom.sessionTitle) {
            const tr = dom.sessionTitle.getBoundingClientRect();
            if (tr.bottom > 0 && tr.top < vh) {
                const tcs = window.getComputedStyle(dom.sessionTitle);
                ctx.fillStyle = tcs.color || '#111111';
                ctx.font = `${tcs.fontWeight} ${tcs.fontSize} ${tcs.fontFamily}`;
                const lh = parseFloat(tcs.lineHeight) || (parseFloat(tcs.fontSize) * 1.25);
                drawWrappedCanvasText(ctx, dom.sessionTitle.innerText, tr.left, tr.top, tr.width + 12, lh);
            }
        }

        if (dom.sessionMeta) {
            const mr = dom.sessionMeta.getBoundingClientRect();
            if (mr.bottom > 0 && mr.top < vh) {
                const mcs = window.getComputedStyle(dom.sessionMeta);
                ctx.fillStyle = mcs.color || '#525252';
                ctx.font = `${mcs.fontWeight} ${mcs.fontSize} ${mcs.fontFamily}`;
                ctx.fillText(dom.sessionMeta.innerText.trim(), mr.left, mr.top);
            }
        }

        [dom.zipBtn, dom.zipWebBtn, dom.driveBtn].forEach((actionBtn) => {
            if (!actionBtn || actionBtn.classList.contains('hidden')) return;
            const ar = actionBtn.getBoundingClientRect();
            if (ar.bottom < 0 || ar.top > vh || ar.width <= 0 || ar.height <= 0) return;
            const acs = window.getComputedStyle(actionBtn);
            ctx.fillStyle = acs.backgroundColor || '#FFFFFF';
            ctx.fillRect(ar.left, ar.top, ar.width, ar.height);
            ctx.strokeStyle = acs.borderTopColor || 'rgba(17, 17, 17, 0.3)';
            ctx.lineWidth = 1;
            ctx.strokeRect(ar.left + 0.5, ar.top + 0.5, ar.width - 1, ar.height - 1);
        });
    }

    ctx.restore();
}

function renderPixelSurface(pixelSize, brightnessVal = 1) {
    const surface = dom.pixelSurface;
    if (!surface) return;

    if (pixelSize <= 2) {
        surface.classList.remove('active');
        return;
    }

    if (!sourceSnapshotCanvas) {
        captureViewportSnapshot();
    }
    if (!sourceSnapshotCanvas) return;

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const sw = Math.max(16, Math.round(vw / pixelSize));
    const sh = Math.max(16, Math.round(vh / pixelSize));

    if (surface.width !== sw || surface.height !== sh) {
        surface.width = sw;
        surface.height = sh;
    }

    const ctx = surface.getContext('2d', { alpha: false });
    if (!ctx) return;
    ctx.imageSmoothingEnabled = false;
    ctx.mozImageSmoothingEnabled = false;
    ctx.webkitImageSmoothingEnabled = false;
    try {
        ctx.drawImage(sourceSnapshotCanvas, 0, 0, sourceSnapshotCanvas.width, sourceSnapshotCanvas.height, 0, 0, sw, sh);
    } catch (_) {}

    if (brightnessVal < 0.99) {
        ctx.fillStyle = `rgba(0, 0, 0, ${(1 - brightnessVal).toFixed(3)})`;
        ctx.fillRect(0, 0, sw, sh);
    }

    surface.classList.add('active');
}

function hidePixelSurface() {
    if (dom.pixelSurface) {
        dom.pixelSurface.classList.remove('active', 'shutter-mode');
    }
    sourceSnapshotCanvas = null;
}

function renderXT4ShutterFrame(progress) {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const blade1 = document.getElementById('blade-1');
    const blade2 = document.getElementById('blade-2');
    const blade3 = document.getElementById('blade-3');
    if (!blade1 || !blade2 || !blade3) return;

    const arcRadiusX = Math.min(vw * 0.11, 130);
    const arcOffsetX = -Math.sin(progress * Math.PI) * arcRadiusX;
    const stowedY = -vh * 0.45;
    const targetY1 = vh * 0.0;
    const targetY2 = vh * 0.32;
    const targetY3 = vh * 0.64;

    const y1 = stowedY + (targetY1 - stowedY) * progress;
    const y2 = stowedY + (targetY2 - stowedY) * progress;
    const y3 = stowedY + (targetY3 - stowedY) * progress;

    const x1 = arcOffsetX * 0.55;
    const x2 = arcOffsetX * 0.82;
    const x3 = arcOffsetX * 1.08;

    blade1.style.transform = `translate3d(${x1.toFixed(1)}px, ${y1.toFixed(1)}px, 0)`;
    blade2.style.transform = `translate3d(${x2.toFixed(1)}px, ${y2.toFixed(1)}px, 0)`;
    blade3.style.transform = `translate3d(${x3.toFixed(1)}px, ${y3.toFixed(1)}px, 0)`;

    const pinBaseX = vw * 0.86;
    const updatePinGroup = (groupId, px, py) => {
        const g = document.getElementById(groupId);
        if (g) g.setAttribute('transform', `translate(${px.toFixed(1)}, ${py.toFixed(1)})`);
    };

    updatePinGroup('pin-group-1', pinBaseX + x1, y1 + vh * 0.18);
    updatePinGroup('pin-group-2', pinBaseX + x2 - 14, y2 + vh * 0.18);
    updatePinGroup('pin-group-3', pinBaseX + x3 - 28, y3 + vh * 0.18);
}

function setShutterPixelProgress(easedProgress) {
    const overlay = dom.shutterGridOverlay;
    if (easedProgress <= 0.02) {
        if (overlay) overlay.classList.remove('active');
        lastAppliedShutterPixelSize = -1;
        hidePixelSurface();
        return;
    }

    if (dom.pixelSurface) {
        dom.pixelSurface.classList.add('shutter-mode');
    }
    if (overlay) overlay.classList.add('active');
    const rawPixelSize = Math.max(2, Math.round(2 + 26 * easedProgress));
    const pixelSize = rawPixelSize % 2 === 0 ? rawPixelSize : rawPixelSize + 1;

    if (pixelSize !== lastAppliedShutterPixelSize) {
        lastAppliedShutterPixelSize = pixelSize;
        renderPixelSurface(pixelSize, 1);
        if (overlay) {
            overlay.style.setProperty('--px-grid-size', `${pixelSize}px`);
        }
    }
}

function resetShutterOverlay() {
    state.isShutterAnimating = false;
    renderXT4ShutterFrame(0);
    setShutterPixelProgress(0);
    if (dom.shutterEl) {
        dom.shutterEl.classList.remove('active');
    }
}

function navigateHomeWithShutter(targetHref) {
    const rawDest = targetHref || '/';
    const dest = window.__ratnejalThemes ? window.__ratnejalThemes.appendThemeToHref(rawDest) : rawDest;
    if (state.isShutterAnimating) return;
    state.isShutterAnimating = true;
    triggerHaptic(12);

    if (hoveredTiltFrame) {
        resetCardTilt(hoveredTiltFrame);
        hoveredTiltFrame = null;
    }

    if (prefersReducedMotion() || !dom.shutterEl) {
        window.location.href = dest;
        return;
    }

    if (lbPixelAnimRaf) {
        cancelAnimationFrame(lbPixelAnimRaf);
        lbPixelAnimRaf = null;
    }

    captureViewportSnapshot();
    dom.shutterEl.classList.add('active');
    const closeDuration = 280;
    const startTime = performance.now();

    function animateClose(now) {
        const elapsed = now - startTime;
        const t = Math.min(elapsed / closeDuration, 1);
        const eased = 1 - Math.pow(1 - t, 3);

        renderXT4ShutterFrame(eased);
        setShutterPixelProgress(eased);

        if (t < 1) {
            requestAnimationFrame(animateClose);
        } else {
            renderXT4ShutterFrame(1);
            try {
                sessionStorage.setItem('ratnejal-shutter-entry', String(Date.now()));
            } catch (_) {}
            window.location.href = dest;
        }
    }

    requestAnimationFrame(animateClose);
}

function setLightboxPixelProgress(eased) {
    lbCurrentPixelProgress = eased;

    if (eased <= 0.02) {
        lastAppliedLbPixelSize = -1;
        hidePixelSurface();
        return;
    }

    const brightVal = 1 - 0.28 * eased;
    const rawSize = Math.max(2, Math.round(2 + 12 * eased));
    const pixelSize = rawSize % 2 === 0 ? rawSize : rawSize + 1;

    if (pixelSize !== lastAppliedLbPixelSize) {
        lastAppliedLbPixelSize = pixelSize;
        renderPixelSurface(pixelSize, brightVal);
        if (dom.lightbox) {
            dom.lightbox.style.setProperty('--lb-grid-size', `${pixelSize}px`);
        }
    }
}

function animateLightboxPixel(targetState, duration = 260, onDone) {
    if (lbPixelAnimRaf) cancelAnimationFrame(lbPixelAnimRaf);

    const startVal = lbCurrentPixelProgress;
    const delta = targetState - startVal;
    const startTime = performance.now();

    function step(now) {
        const t = Math.min((now - startTime) / duration, 1);
        const eased = targetState > startVal
            ? 1 - Math.pow(1 - t, 3)
            : 1 - Math.pow(t, 3);
        const current = targetState > startVal
            ? startVal + delta * eased
            : startVal * eased;

        setLightboxPixelProgress(current);

        if (t < 1) {
            lbPixelAnimRaf = requestAnimationFrame(step);
        } else {
            setLightboxPixelProgress(targetState);
            lbPixelAnimRaf = null;
            if (onDone) onDone();
        }
    }
    lbPixelAnimRaf = requestAnimationFrame(step);
}

function applyCardTilt(frame, clientX, clientY) {
    const glare = frame.querySelector('.steam-glare');
    const borderEl = frame.querySelector('.steam-border');
    const rect = frame._restRect || frame.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;

    const centerX = rect.width / 2;
    const centerY = rect.height / 2;
    const maxTilt = window.innerWidth < 768 ? 7 : 12;
    const rotateX = ((y - centerY) / Math.max(centerY, 1)) * -maxTilt;
    const rotateY = ((x - centerX) / Math.max(centerX, 1)) * maxTilt;

    frame.classList.add('tilt-active');
    frame._tiltX = rotateX;
    frame._tiltY = rotateY;
    if (window.__ratnejalThemes && window.__ratnejalThemes.onTiltChange) {
        window.__ratnejalThemes.onTiltChange(frame, true);
    }
    const card = frame.closest('.photo-card');
    const row = frame.closest('.photo-row');
    if (card) card.classList.add('has-tilt');
    if (row) row.classList.add('has-tilt');

    frame.style.transform = `perspective(1000px) rotateX(${rotateX.toFixed(2)}deg) rotateY(${rotateY.toFixed(2)}deg) scale3d(1.025, 1.025, 1.025) translateY(-3px)`;
    if (!IS_WEBKIT && !IS_GECKO) {
        frame.style.boxShadow = `${(-rotateY * 1.1).toFixed(1)}px ${(rotateX * 1.1 + 14).toFixed(1)}px 28px rgba(0,0,0,0.14)`;
    }

    const percentX = (x / Math.max(rect.width, 1)) * 100;
    const percentY = (y / Math.max(rect.height, 1)) * 100;

    if (glare) {
        const glareAlpha = (IS_GECKO || IS_WEBKIT) ? 0.34 : 0.55;
        glare.style.opacity = '1';
        glare.style.background = `radial-gradient(circle at ${percentX.toFixed(1)}% ${percentY.toFixed(1)}%, rgba(255,255,255,${glareAlpha}) 0%, rgba(255,255,255,0) 65%)`;
    }

    if (borderEl) {
        const edgeRadius = Math.max(115, Math.round(Math.hypot(rect.width, rect.height) * 0.44));
        borderEl.style.opacity = '1';
        borderEl.style.background = `radial-gradient(circle ${edgeRadius}px at ${percentX.toFixed(1)}% ${percentY.toFixed(1)}%, rgba(var(--tilt-edge-rgb, 17, 17, 17), 0.95) 0%, rgba(var(--tilt-edge-rgb, 17, 17, 17), 0.58) 42%, rgba(var(--tilt-edge-rgb, 17, 17, 17), 0.12) 72%, rgba(var(--tilt-edge-rgb, 17, 17, 17), 0) 100%)`;
    }
}

function resetCardTilt(frame) {
    if (!frame) return;
    const glare = frame.querySelector('.steam-glare');
    const borderEl = frame.querySelector('.steam-border');
    frame.classList.remove('tilt-active');
    frame._tiltX = 0;
    frame._tiltY = 0;
    if (window.__ratnejalThemes && window.__ratnejalThemes.onTiltChange) {
        window.__ratnejalThemes.onTiltChange(frame, false);
    }
    frame.style.transform = '';
    frame.style.boxShadow = '';
    const card = frame.closest('.photo-card');
    const row = frame.closest('.photo-row');
    if (card) card.classList.remove('has-tilt');
    if (row) row.classList.remove('has-tilt');
    if (glare) {
        glare.style.opacity = '0';
    }
    if (borderEl) {
        borderEl.style.opacity = '0';
    }
}

function initSteamCards() {
    let mouseMoveRaf = null;
    let scrollSyncTimer = null;
    let pendingX = 0;
    let pendingY = 0;
    let lastPointerX = 0;
    let lastPointerY = 0;
    let hasPointerPos = false;
    const isTouchOnly = Boolean(window.matchMedia && window.matchMedia('(hover: none)').matches);

    const canTilt = () => !state.lbOpen && !state.isShutterAnimating && !isMobileViewport() && !isTouchOnly && !prefersReducedMotion();

    const inside = (r, x, y, margin) =>
        r && r.width > 0 && r.height > 0 &&
        x >= r.left - margin && x <= r.right + margin &&
        y >= r.top - margin && y <= r.bottom + margin;

    const clearTilt = () => {
        if (hoveredTiltFrame) {
            resetCardTilt(hoveredTiltFrame);
            hoveredTiltFrame = null;
        }
    };

    const activateCandidate = (candidate, clientX, clientY) => {
        if (!candidate) return;
        if (hoveredTiltFrame && hoveredTiltFrame !== candidate) {
            resetCardTilt(hoveredTiltFrame);
        }
        if (window.getComputedStyle(candidate).transform !== 'none') {
            candidate.style.transition = 'none';
            candidate.style.transform = 'none';
            candidate._restRect = candidate.getBoundingClientRect();
            candidate.style.transform = '';
            candidate.style.transition = '';
        } else {
            candidate._restRect = candidate.getBoundingClientRect();
        }
        hoveredTiltFrame = candidate;
        applyCardTilt(candidate, clientX, clientY);
    };

    const findFrameAtPoint = (x, y) => {
        const el = document.elementFromPoint(x, y);
        return (el && el.closest) ? el.closest('.photo-frame.steam-card') : null;
    };

    const syncTiltUnderPointer = () => {
        if (!hasPointerPos || !canTilt()) {
            clearTilt();
            return;
        }
        const candidate = findFrameAtPoint(lastPointerX, lastPointerY);
        if (!candidate) {
            clearTilt();
            return;
        }
        activateCandidate(candidate, lastPointerX, lastPointerY);
    };

    window.addEventListener('mouseover', (e) => {
        lastPointerX = e.clientX;
        lastPointerY = e.clientY;
        hasPointerPos = true;
        if (!canTilt()) return;
        const candidate = e.target && e.target.closest ? e.target.closest('.photo-frame.steam-card') : null;
        if (!candidate || candidate === hoveredTiltFrame) return;
        activateCandidate(candidate, e.clientX, e.clientY);
    }, { passive: true });

    window.addEventListener('mousemove', (e) => {
        lastPointerX = e.clientX;
        lastPointerY = e.clientY;
        hasPointerPos = true;
        if (!canTilt()) {
            clearTilt();
            return;
        }
        pendingX = e.clientX;
        pendingY = e.clientY;
        if (mouseMoveRaf) return;

        mouseMoveRaf = requestAnimationFrame(() => {
            mouseMoveRaf = null;
            if (!canTilt()) {
                clearTilt();
                return;
            }
            if (hoveredTiltFrame && !document.body.contains(hoveredTiltFrame)) {
                hoveredTiltFrame = null;
            }
            if (!hoveredTiltFrame) {
                const candidate = findFrameAtPoint(pendingX, pendingY);
                if (candidate) {
                    activateCandidate(candidate, pendingX, pendingY);
                }
                return;
            }
            const r = hoveredTiltFrame._restRect;
            if (r && inside(r, pendingX, pendingY, 0)) {
                applyCardTilt(hoveredTiltFrame, pendingX, pendingY);
            } else if (r && inside(r, pendingX, pendingY, 22)) {
                const under = findFrameAtPoint(pendingX, pendingY);
                if (under && under !== hoveredTiltFrame) {
                    activateCandidate(under, pendingX, pendingY);
                } else {
                    applyCardTilt(hoveredTiltFrame, pendingX, pendingY);
                }
            } else {
                clearTilt();
                const under = findFrameAtPoint(pendingX, pendingY);
                if (under) {
                    activateCandidate(under, pendingX, pendingY);
                }
            }
        });
    }, { passive: true });

    window.addEventListener('wheel', (e) => {
        lastPointerX = e.clientX;
        lastPointerY = e.clientY;
        hasPointerPos = true;
    }, { passive: true });

    window.addEventListener('scroll', () => {
        clearTilt();
        if (scrollSyncTimer) {
            window.clearTimeout(scrollSyncTimer);
        }
        scrollSyncTimer = window.setTimeout(() => {
            scrollSyncTimer = null;
            syncTiltUnderPointer();
        }, 65);
    }, { passive: true });

    window.addEventListener('resize', () => {
        if (scrollSyncTimer) {
            window.clearTimeout(scrollSyncTimer);
            scrollSyncTimer = null;
        }
        clearTilt();
    }, { passive: true });

    document.documentElement.addEventListener('mouseleave', () => {
        hasPointerPos = false;
        clearTilt();
    }, { passive: true });

    window.addEventListener('blur', () => {
        hasPointerPos = false;
        clearTilt();
    }, { passive: true });
}

function computeJustifiedRows(photos, containerWidth) {
    const mobile = containerWidth < 640;
    if (mobile) {
        const gap = 12;
        const rows = [];
        let pendingPortrait = null;

        const flushPendingPortrait = () => {
            if (!pendingPortrait) return;
            const r = pendingPortrait.photo.ratio;
            const h = containerWidth / r;
            rows.push({
                items: [pendingPortrait],
                sumRatio: r,
                rowHeight: h,
                isLastIncomplete: false,
                gap
            });
            pendingPortrait = null;
        };

        photos.forEach((photo, index) => {
            const entry = { photo, index };
            const isLandscape = photo.ratio >= 1.15;
            if (isLandscape) {
                flushPendingPortrait();
                rows.push({
                    items: [entry],
                    sumRatio: photo.ratio,
                    rowHeight: containerWidth / photo.ratio,
                    isLastIncomplete: false,
                    gap
                });
            } else if (!pendingPortrait) {
                pendingPortrait = entry;
            } else {
                const sumRatio = pendingPortrait.photo.ratio + photo.ratio;
                const rowHeight = (containerWidth - gap) / sumRatio;
                rows.push({
                    items: [pendingPortrait, entry],
                    sumRatio,
                    rowHeight,
                    isLastIncomplete: false,
                    gap
                });
                pendingPortrait = null;
            }
        });

        flushPendingPortrait();
        return rows;
    }

    const gap = containerWidth >= 1320 ? 28 : (containerWidth >= 960 ? 24 : 20);
    const targetH = containerWidth >= 1240 ? 390 : (containerWidth >= 900 ? 340 : 290);
    const maxPerRow = containerWidth >= 1240 ? 5 : (containerWidth >= 900 ? 4 : 3);
    const minCardW = 195;

    const rows = [];
    let current = [];
    let sumRatio = 0;
    let minRatio = Infinity;

    for (let i = 0; i < photos.length; i += 1) {
        const photo = photos[i];
        const entry = { photo, index: i };

        if (!current.length) {
            current.push(entry);
            sumRatio = photo.ratio;
            minRatio = photo.ratio;
            continue;
        }

        const nextLen = current.length + 1;
        const nextSum = sumRatio + photo.ratio;
        const nextMinRatio = Math.min(minRatio, photo.ratio);

        const curH = (containerWidth - (current.length - 1) * gap) / sumRatio;
        const nextH = (containerWidth - (nextLen - 1) * gap) / nextSum;

        const nextTooNarrow = nextH * nextMinRatio < minCardW;
        const exceedsMax = nextLen > maxPerRow;
        const curCloseEnough = curH <= targetH * 1.14 && Math.abs(curH - targetH) <= Math.abs(nextH - targetH);

        if (exceedsMax || nextTooNarrow || curCloseEnough) {
            rows.push({
                items: current,
                sumRatio,
                rowHeight: curH,
                isLastIncomplete: false,
                gap
            });
            current = [entry];
            sumRatio = photo.ratio;
            minRatio = photo.ratio;
        } else {
            current.push(entry);
            sumRatio = nextSum;
            minRatio = nextMinRatio;
        }
    }

    if (current.length) {
        const naturalH = (containerWidth - (current.length - 1) * gap) / sumRatio;
        const isLastIncomplete = naturalH > targetH * 1.24;
        rows.push({
            items: current,
            sumRatio,
            rowHeight: isLastIncomplete ? targetH : naturalH,
            isLastIncomplete,
            gap
        });
    }

    return rows;
}

function createPhotoCardElement(photo, index) {
    const card = document.createElement('article');
    card.className = 'photo-card';
    card.setAttribute('role', 'listitem');
    card.dataset.index = String(index);

    const frame = document.createElement('div');
    frame.className = 'photo-frame steam-card';
    frame.setAttribute('role', 'button');
    frame.setAttribute('tabindex', '0');
    frame.setAttribute('aria-label', `Открыть ${photo.name}`);
    frame.style.aspectRatio = `${photo.dims.w} / ${photo.dims.h}`;

    const img = document.createElement('img');
    img.className = 'photo-img';
    img.loading = index < 8 ? 'eager' : 'lazy';
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    img.draggable = false;
    img.alt = photo.baseName;

    const markLoaded = () => {
        img.classList.add('is-loaded');
    };
    img.addEventListener('load', markLoaded, { once: true });
    img.addEventListener('error', markLoaded, { once: true });
    img.src = photo.gridThumbUrl;
    if (img.complete && img.naturalWidth > 0) {
        markLoaded();
    }

    const glare = document.createElement('div');
    glare.className = 'steam-glare';

    const borderEl = document.createElement('div');
    borderEl.className = 'steam-border';

    frame.appendChild(img);
    frame.appendChild(glare);
    frame.appendChild(borderEl);

    const bar = document.createElement('div');
    bar.className = 'photo-bar';

    const nameEl = document.createElement('span');
    nameEl.className = 'photo-name';
    nameEl.textContent = photo.baseName;
    nameEl.title = photo.name;

    const dlGroup = document.createElement('div');
    dlGroup.className = 'photo-dl-group';

    if (!photo.isWebOnly) {
        const origBtn = document.createElement('button');
        origBtn.type = 'button';
        origBtn.className = 'dl-btn dl-btn-original';
        origBtn.dataset.dlKind = 'original';
        origBtn.dataset.fileId = photo.id;
        origBtn.dataset.fileName = photo.name;
        origBtn.dataset.idleLabel = '↓ оригинал';
        origBtn.textContent = '↓ оригинал';
        origBtn.setAttribute('aria-label', `Скачать оригинал ${photo.name}`);
        dlGroup.appendChild(origBtn);
    }

    if (photo.webFile) {
        const webBtn = document.createElement('button');
        webBtn.type = 'button';
        webBtn.className = 'dl-btn dl-btn-web';
        webBtn.dataset.dlKind = 'web';
        webBtn.dataset.fileId = photo.webFile.id;
        webBtn.dataset.fileName = photo.webFile.name;
        webBtn.dataset.idleLabel = '↓ для соцсетей';
        webBtn.textContent = '↓ для соцсетей';
        webBtn.setAttribute('aria-label', `Скачать для соцсетей ${photo.webFile.name}`);
        dlGroup.appendChild(webBtn);
    }

    bar.appendChild(nameEl);
    bar.appendChild(dlGroup);
    card.appendChild(frame);
    card.appendChild(bar);
    return card;
}

function layoutPhotoRows(force = false) {
    if (!state.photos.length || !state.cardEls.length) return;
    const width = dom.photoGrid.clientWidth || Math.min(1528, window.innerWidth - 32);
    if (!force && state.lastLayoutWidth && Math.abs(width - state.lastLayoutWidth) < 24) {
        return;
    }
    state.lastLayoutWidth = width;

    const rows = computeJustifiedRows(state.photos, width);
    const fragment = document.createDocumentFragment();

    rows.forEach((row) => {
        const rowEl = document.createElement('div');
        rowEl.className = 'photo-row';
        if (row.isLastIncomplete) {
            const maxW = Math.round(row.rowHeight * row.sumRatio + (row.items.length - 1) * row.gap);
            rowEl.style.maxWidth = `${Math.min(width, maxW)}px`;
        }

        const mobile = width < 640;
        const narrowLimit = mobile ? 196 : 236;
        const compactLimit = mobile ? 252 : 276;
        row.items.forEach(({ photo, index }) => {
            const card = state.cardEls[index];
            const cardW = row.rowHeight * photo.ratio;
            card.style.flex = `${photo.ratio.toFixed(4)} 1 0%`;
            card.classList.toggle('is-narrow-bar', cardW < narrowLimit);
            card.classList.toggle('is-compact-bar', cardW >= narrowLimit && cardW < compactLimit);
            rowEl.appendChild(card);
        });

        fragment.appendChild(rowEl);
    });

    dom.photoGrid.innerHTML = '';
    dom.photoGrid.appendChild(fragment);
    if (window.__ratnejalThemes) window.__ratnejalThemes.refresh();
}

function renderGallery() {
    const title = state.folderName || 'съёмка';
    document.title = `${title} — ratnejal`;
    dom.sessionTitle.textContent = title;

    const count = state.photos.length;
    const hasWeb = state.photos.some((p) => Boolean(p.webFile));
    const metaParts = [`${count} фото`];
    if (state.isWebOnly) {
        metaParts.push('только сжатые версии для соцсетей');
    } else if (hasWeb) {
        metaParts.push('оригиналы и версии для соцсетей');
    } else {
        metaParts.push('оригиналы в полном качестве');
    }
    dom.sessionMeta.textContent = metaParts.join(' · ');
    dom.navCount.textContent = 'материалы съёмки';

    if (state.zipOriginal) {
        dom.zipBtn.href = buildDriveDownloadUrl(state.zipOriginal.id);
        const zipSizeStr = formatFileSize(state.zipOriginal.size);
        dom.zipSize.textContent = zipSizeStr ? `· ${zipSizeStr}` : '';
        dom.zipBtn.classList.remove('hidden');
    } else {
        dom.zipBtn.classList.add('hidden');
    }

    if (state.zipWeb) {
        dom.zipWebBtn.href = buildDriveDownloadUrl(state.zipWeb.id);
        const zipWebSizeStr = formatFileSize(state.zipWeb.size);
        dom.zipWebSize.textContent = zipWebSizeStr ? `· ${zipWebSizeStr}` : '';
        dom.zipWebBtn.classList.remove('hidden');
    } else {
        dom.zipWebBtn.classList.add('hidden');
    }

    if (dom.zipGroup) {
        dom.zipGroup.classList.toggle('hidden', !state.zipOriginal && !state.zipWeb);
    }

    const actionsWrap = dom.driveBtn ? dom.driveBtn.closest('.session-actions') : null;
    if (actionsWrap) {
        actionsWrap.classList.toggle('has-two-zips', Boolean(state.zipOriginal && state.zipWeb));
    }

    dom.driveBtn.href = buildDriveFolderUrl(state.folderId);
    dom.driveBtn.classList.remove('hidden');

    state.cardEls = state.photos.map((photo, index) => createPhotoCardElement(photo, index));
    state.lastLayoutWidth = 0;

    setVisibleState('gallery');
    layoutPhotoRows(true);
}

function lockBodyScroll() {
    if (state.scrollLocked) return;
    const sbWidth = Math.max(0, window.innerWidth - document.documentElement.clientWidth);
    if (sbWidth > 0) {
        document.body.style.paddingRight = `${sbWidth}px`;
    }
    document.body.classList.add('lb-open');
    state.scrollLocked = true;
}

function unlockBodyScroll() {
    if (!state.scrollLocked) return;
    document.body.classList.remove('lb-open');
    document.body.style.paddingRight = '';
    state.scrollLocked = false;
}

function scrollCardToCenter(cardEl) {
    if (!cardEl || !document.body.contains(cardEl)) return;
    const wasLocked = state.scrollLocked;
    if (wasLocked) {
        document.body.classList.remove('lb-open');
    }
    const rect = cardEl.getBoundingClientRect();
    const targetY = Math.max(0, window.scrollY + rect.top - (window.innerHeight - rect.height) / 2);
    window.scrollTo(0, targetY);
    if (wasLocked) {
        document.body.classList.add('lb-open');
    }
}

function centerCardInViewport(cardEl) {
    if (!cardEl) return;
    scrollCardToCenter(cardEl);
    if (state.lbOpen && !prefersReducedMotion()) {
        captureViewportSnapshot();
        const rawSize = Math.max(2, Math.round(2 + 12 * lbCurrentPixelProgress));
        const pixelSize = rawSize % 2 === 0 ? rawSize : rawSize + 1;
        renderPixelSurface(pixelSize, 1 - 0.28 * lbCurrentPixelProgress);
    }
}

function clampLightboxPan() {
    if (state.lbScale <= 1.02) {
        state.lbPanX = 0;
        state.lbPanY = 0;
        return;
    }
    const baseW = dom.lbImg.offsetWidth || window.innerWidth * 0.85;
    const baseH = dom.lbImg.offsetHeight || window.innerHeight * 0.72;
    const maxX = Math.max(0, (baseW * state.lbScale - window.innerWidth * 0.92) / 2 + 40);
    const maxY = Math.max(0, (baseH * state.lbScale - window.innerHeight * 0.8) / 2 + 40);
    state.lbPanX = Math.max(-maxX, Math.min(maxX, state.lbPanX));
    state.lbPanY = Math.max(-maxY, Math.min(maxY, state.lbPanY));
}

function applyLightboxTransform(withTransition) {
    dom.lbImg.classList.toggle('gesture-active', !withTransition);
    if (state.lbScale > 1.02) {
        clampLightboxPan();
    }
    dom.lbImg.style.transform = `translate3d(${state.lbPanX.toFixed(1)}px, ${state.lbPanY.toFixed(1)}px, 0) scale(${state.lbScale.toFixed(3)})`;
}

function resetLightboxZoom(withTransition) {
    state.lbScale = 1;
    state.lbPanX = 0;
    state.lbPanY = 0;
    applyLightboxTransform(withTransition);
}

function preloadLightboxImage(photo) {
    if (!photo || !photo.lightboxUrl) return;
    const url = photo.lightboxUrl;
    if (state.loadedHiResUrls.has(url) || state.loadingHiResUrls.has(url)) return;
    if (state.loadedHiResUrls.size > 48) {
        state.loadedHiResUrls.clear();
    }
    state.loadingHiResUrls.add(url);
    const img = new Image();
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    img.onload = () => {
        state.loadingHiResUrls.delete(url);
        state.loadedHiResUrls.add(url);
    };
    img.onerror = () => {
        state.loadingHiResUrls.delete(url);
    };
    img.src = url;
}

function updateLightboxSlide(shouldScrollPage = false) {
    if (!state.photos.length) return;
    const photo = state.photos[state.lbIndex];
    if (!photo) return;
    const activeCard = state.cardEls[state.lbIndex] || null;
    state.lastViewedCard = activeCard;

    resetLightboxZoom(true);

    dom.lbFilename.textContent = photo.name;
    dom.lbFilesize.textContent = formatFileSize(photo.size);
    dom.lbCounter.textContent = `${state.lbIndex + 1} / ${state.photos.length}`;

    if (!photo.isWebOnly) {
        dom.lbDlOriginal.classList.remove('hidden');
        dom.lbDlOriginal.dataset.fileId = photo.id;
        dom.lbDlOriginal.dataset.fileName = photo.name;
        dom.lbDlOriginal.dataset.idleLabel = '↓ оригинал';
        updateButtonBusyState(dom.lbDlOriginal, state.activeDownloads.has(photo.id), '↓ оригинал');
    } else {
        dom.lbDlOriginal.classList.add('hidden');
        delete dom.lbDlOriginal.dataset.fileId;
        delete dom.lbDlOriginal.dataset.fileName;
    }

    if (photo.webFile) {
        dom.lbDlWeb.classList.remove('hidden');
        dom.lbDlWeb.dataset.fileId = photo.webFile.id;
        dom.lbDlWeb.dataset.fileName = photo.webFile.name;
        dom.lbDlWeb.dataset.idleLabel = '↓ для соцсетей';
        updateButtonBusyState(dom.lbDlWeb, state.activeDownloads.has(photo.webFile.id), '↓ для соцсетей');
    } else {
        dom.lbDlWeb.classList.add('hidden');
        delete dom.lbDlWeb.dataset.fileId;
        delete dom.lbDlWeb.dataset.fileName;
    }

    const token = ++state.lbLoadToken;
    dom.lbImg.alt = photo.baseName;

    if (state.loadedHiResUrls.has(photo.lightboxUrl)) {
        dom.lbLoader.classList.remove('is-active');
        dom.lbImg.src = photo.lightboxUrl;
    } else {
        dom.lbImg.src = photo.gridThumbUrl;
        dom.lbLoader.classList.add('is-active');

        const hi = new Image();
        hi.decoding = 'async';
        hi.referrerPolicy = 'no-referrer';

        const applyHi = () => {
            state.loadedHiResUrls.add(photo.lightboxUrl);
            state.loadingHiResUrls.delete(photo.lightboxUrl);
            if (!state.lbOpen || state.lbLoadToken !== token) return;
            dom.lbImg.src = photo.lightboxUrl;
            dom.lbLoader.classList.remove('is-active');
        };

        hi.onload = () => {
            if (!IS_WEBKIT && typeof hi.decode === 'function') {
                hi.decode().then(applyHi).catch(applyHi);
            } else {
                applyHi();
            }
        };
        hi.onerror = () => {
            state.loadingHiResUrls.delete(photo.lightboxUrl);
            if (state.lbLoadToken === token) {
                dom.lbLoader.classList.remove('is-active');
            }
        };
        hi.src = photo.lightboxUrl;
    }

    if (state.photos.length > 1) {
        const nextPhoto = state.photos[(state.lbIndex + 1) % state.photos.length];
        const prevPhoto = state.photos[(state.lbIndex - 1 + state.photos.length) % state.photos.length];
        preloadLightboxImage(nextPhoto);
        preloadLightboxImage(prevPhoto);
    }

    if (shouldScrollPage && activeCard) {
        centerCardInViewport(activeCard);
    }
}

function openLightbox(index, triggerEl) {
    if (!state.photos.length) return;
    triggerHaptic(12);

    if (hoveredTiltFrame) {
        resetCardTilt(hoveredTiltFrame);
        hoveredTiltFrame = null;
    }

    state.lbTriggerEl = triggerEl || null;
    state.lbIndex = ((index % state.photos.length) + state.photos.length) % state.photos.length;
    state.lbOpen = true;

    if (!prefersReducedMotion()) {
        captureViewportSnapshot();
    }

    lockBodyScroll();
    resetLightboxZoom(false);
    updateLightboxSlide(false);

    try {
        history.pushState({ sessionLightbox: true }, '', window.location.href);
    } catch (_) {}

    dom.lightbox.classList.add('active');
    dom.lightbox.setAttribute('aria-hidden', 'false');

    if (!prefersReducedMotion()) {
        animateLightboxPixel(1, 270);
    }

    if (document.documentElement.classList.contains('keyboard-nav')) {
        requestAnimationFrame(() => dom.lbClose.focus({ preventScroll: true }));
    } else if (document.activeElement && typeof document.activeElement.blur === 'function') {
        document.activeElement.blur();
    }
}

function stepLightbox(delta) {
    if (!state.lbOpen || state.photos.length <= 1) return;
    triggerHaptic(7);
    state.lbIndex = (state.lbIndex + delta + state.photos.length) % state.photos.length;
    updateLightboxSlide(true);
}

function closeLightbox(fromHistory = false) {
    if (!state.lbOpen) return;
    triggerHaptic(7);

    state.lbOpen = false;
    state.lbLoadToken += 1;
    dom.lbLoader.classList.remove('is-active');
    resetLightboxZoom(true);

    if (!fromHistory && history.state && history.state.sessionLightbox) {
        try {
            history.back();
        } catch (_) {}
    }

    dom.lightbox.classList.remove('active');
    dom.lightbox.setAttribute('aria-hidden', 'true');

    const targetCard = state.lastViewedCard || (state.lbTriggerEl && state.lbTriggerEl.closest('.photo-card'));
    if (targetCard && document.body.contains(targetCard)) {
        scrollCardToCenter(targetCard);
    }

    const finishClose = () => {
        if (state.lbOpen) return;
        unlockBodyScroll();
        if (targetCard && document.body.contains(targetCard)) {
            scrollCardToCenter(targetCard);
            if (document.documentElement.classList.contains('keyboard-nav')) {
                const focusTarget = targetCard.querySelector('.photo-frame') || targetCard;
                focusTarget.focus({ preventScroll: true });
            }
        }
        if (!document.documentElement.classList.contains('keyboard-nav') && document.activeElement && typeof document.activeElement.blur === 'function') {
            document.activeElement.blur();
        }
        state.lbTriggerEl = null;
        state.lastViewedCard = null;
    };

    if (prefersReducedMotion()) {
        hidePixelSurface();
        finishClose();
        return;
    }

    animateLightboxPixel(0, 240, finishClose);
}

function bindLightboxInteractions() {
    dom.lbClose.addEventListener('click', () => closeLightbox(false));
    dom.lbPrev.addEventListener('click', () => stepLightbox(-1));
    dom.lbNext.addEventListener('click', () => stepLightbox(1));

    dom.lbDlOriginal.addEventListener('click', () => {
        downloadDriveFile(dom.lbDlOriginal.dataset.fileId, dom.lbDlOriginal.dataset.fileName);
    });

    dom.lbDlWeb.addEventListener('click', () => {
        downloadDriveFile(dom.lbDlWeb.dataset.fileId, dom.lbDlWeb.dataset.fileName);
    });

    let isPinching = false;
    let wasMultiTouch = false;
    let initialPinchDist = 0;
    let initialPinchScale = 1;
    let touchStartX = 0;
    let touchStartY = 0;
    let startPanX = 0;
    let startPanY = 0;
    let lastTapTime = 0;

    const getTouchDist = (t1, t2) => Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);

    dom.lbStage.addEventListener('touchstart', (e) => {
        if (!state.lbOpen) return;
        if (e.touches.length >= 2) {
            isPinching = true;
            wasMultiTouch = true;
            initialPinchDist = getTouchDist(e.touches[0], e.touches[1]);
            initialPinchScale = state.lbScale;
        } else if (e.touches.length === 1) {
            isPinching = false;
            touchStartX = e.touches[0].clientX;
            touchStartY = e.touches[0].clientY;
            startPanX = state.lbPanX;
            startPanY = state.lbPanY;
        }
    }, { passive: true });

    dom.lbStage.addEventListener('touchmove', (e) => {
        if (!state.lbOpen) return;
        if (e.touches.length >= 2 && isPinching) {
            e.preventDefault();
            const dist = getTouchDist(e.touches[0], e.touches[1]);
            if (initialPinchDist > 10) {
                state.lbScale = Math.min(4.5, Math.max(1, initialPinchScale * (dist / initialPinchDist)));
                if (state.lbScale <= 1.02) {
                    state.lbPanX = 0;
                    state.lbPanY = 0;
                }
                applyLightboxTransform(false);
            }
        } else if (e.touches.length === 1 && !wasMultiTouch) {
            const dx = e.touches[0].clientX - touchStartX;
            const dy = e.touches[0].clientY - touchStartY;
            if (state.lbScale > 1.05) {
                e.preventDefault();
                state.lbPanX = startPanX + dx;
                state.lbPanY = startPanY + dy;
                applyLightboxTransform(false);
            } else if (Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy)) {
                e.preventDefault();
                state.lbPanX = dx * 0.42;
                applyLightboxTransform(false);
            }
        }
    }, { passive: false });

    dom.lbStage.addEventListener('touchend', (e) => {
        if (!state.lbOpen) return;
        if (e.touches.length < 2) {
            isPinching = false;
        }
        if (wasMultiTouch) {
            if (e.touches.length === 0) {
                wasMultiTouch = false;
                if (state.lbScale < 1.06) {
                    resetLightboxZoom(true);
                }
            }
            return;
        }

        if (e.changedTouches[0]) {
            const dx = e.changedTouches[0].clientX - touchStartX;
            const dy = e.changedTouches[0].clientY - touchStartY;

            if (Math.hypot(dx, dy) < 10 && e.target === dom.lbImg) {
                const now = Date.now();
                if (now - lastTapTime < 280) {
                    lastTapTime = 0;
                    state.lbScale = state.lbScale > 1.2 ? 1 : 2.2;
                    if (state.lbScale === 1) {
                        state.lbPanX = 0;
                        state.lbPanY = 0;
                    }
                    applyLightboxTransform(true);
                    return;
                }
                lastTapTime = now;
            }

            if (state.lbScale <= 1.05) {
                if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy)) {
                    stepLightbox(dx < 0 ? 1 : -1);
                } else {
                    resetLightboxZoom(true);
                }
            }
        }
    }, { passive: true });

    let isMouseDragging = false;
    let mouseStartX = 0;
    let mouseStartY = 0;
    let mouseMoved = false;

    dom.lbStage.addEventListener('dblclick', (e) => {
        if (!state.lbOpen || e.target !== dom.lbImg) return;
        state.lbScale = state.lbScale > 1.2 ? 1 : 2.2;
        if (state.lbScale === 1) {
            state.lbPanX = 0;
            state.lbPanY = 0;
        }
        applyLightboxTransform(true);
    });

    dom.lbStage.addEventListener('mousedown', (e) => {
        if (!state.lbOpen || e.button !== 0) return;
        isMouseDragging = true;
        mouseMoved = false;
        mouseStartX = e.clientX;
        mouseStartY = e.clientY;
        startPanX = state.lbPanX;
        startPanY = state.lbPanY;
    });

    window.addEventListener('mousemove', (e) => {
        if (!state.lbOpen || !isMouseDragging) return;
        const dx = e.clientX - mouseStartX;
        const dy = e.clientY - mouseStartY;
        if (Math.hypot(dx, dy) > 6) {
            mouseMoved = true;
        }
        if (state.lbScale > 1.05) {
            state.lbPanX = startPanX + dx;
            state.lbPanY = startPanY + dy;
            applyLightboxTransform(false);
        } else {
            state.lbPanX = dx * 0.38;
            applyLightboxTransform(false);
        }
    }, { passive: true });

    window.addEventListener('mouseup', (e) => {
        if (!state.lbOpen || !isMouseDragging) return;
        isMouseDragging = false;
        const dx = e.clientX - mouseStartX;
        const dy = e.clientY - mouseStartY;

        if (state.lbScale <= 1.05) {
            if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy)) {
                stepLightbox(dx < 0 ? 1 : -1);
            } else {
                resetLightboxZoom(true);
            }
        }
        window.setTimeout(() => {
            mouseMoved = false;
        }, 0);
    }, { passive: true });

    dom.lbStage.addEventListener('click', (e) => {
        if (mouseMoved) {
            e.stopPropagation();
            mouseMoved = false;
            return;
        }
        if (e.target === dom.lbStage) {
            closeLightbox(false);
        }
    });

    dom.lightbox.addEventListener('click', (e) => {
        if (e.target === dom.lightbox) {
            closeLightbox(false);
        }
    });

    let wheelSwipeCooldown = 0;
    dom.lightbox.addEventListener('wheel', (e) => {
        if (!state.lbOpen) return;
        e.preventDefault();

        const isPinchGesture = e.ctrlKey;
        const isMouseWheelZoom = !e.ctrlKey && (
            e.deltaMode === 1 ||
            e.deltaMode === 2 ||
            (Math.abs(e.deltaX) === 0 && Math.abs(e.deltaY) >= 40)
        );

        if (isPinchGesture || isMouseWheelZoom) {
            const normalizedDeltaY = e.deltaMode === 1 ? e.deltaY * 36 : (e.deltaMode === 2 ? e.deltaY * 120 : e.deltaY);
            const zoomFactor = isPinchGesture
                ? -normalizedDeltaY * 0.014
                : Math.max(-0.28, Math.min(0.28, -normalizedDeltaY * 0.0024));
            state.lbScale = Math.min(4.5, Math.max(1, state.lbScale * (1 + zoomFactor)));
            if (state.lbScale <= 1.03) {
                state.lbScale = 1;
                state.lbPanX = 0;
                state.lbPanY = 0;
            }
            applyLightboxTransform(false);
            return;
        }

        if (state.lbScale > 1.05) {
            state.lbPanX -= e.deltaX;
            state.lbPanY -= e.deltaY;
            applyLightboxTransform(false);
            return;
        }

        const now = performance.now();
        if (Math.abs(e.deltaX) > Math.abs(e.deltaY) * 1.2 && Math.abs(e.deltaX) > 16) {
            if (now - wheelSwipeCooldown > 420) {
                wheelSwipeCooldown = now;
                stepLightbox(e.deltaX > 0 ? 1 : -1);
            }
        }
    }, { passive: false });

    window.addEventListener('keydown', (e) => {
        if (!state.lbOpen) return;
        if (e.key === 'ArrowRight') {
            e.preventDefault();
            stepLightbox(1);
        } else if (e.key === 'ArrowLeft') {
            e.preventDefault();
            stepLightbox(-1);
        } else if (e.key === 'Escape') {
            e.preventDefault();
            closeLightbox(false);
        } else if ([' ', 'Spacebar', 'PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
            e.preventDefault();
        }
    });

    window.addEventListener('popstate', () => {
        if (state.lbOpen) {
            closeLightbox(true);
        }
    });

    let resizeTimer = null;
    window.addEventListener('resize', () => {
        if (state.lbOpen && state.lbScale > 1.02) {
            applyLightboxTransform(false);
        }
        if (resizeTimer) window.clearTimeout(resizeTimer);
        resizeTimer = window.setTimeout(() => {
            resizeTimer = null;
            layoutPhotoRows(false);
        }, 110);
    }, { passive: true });
}

function bindGridInteractions() {
    dom.photoGrid.addEventListener('click', (e) => {
        const dlBtn = e.target.closest('.dl-btn');
        if (dlBtn) {
            e.stopPropagation();
            downloadDriveFile(dlBtn.dataset.fileId, dlBtn.dataset.fileName);
            return;
        }

        let frame = e.target.closest('.photo-frame');
        if (!frame && hoveredTiltFrame && dom.photoGrid.contains(hoveredTiltFrame)) {
            frame = hoveredTiltFrame;
        }
        if (frame) {
            const card = frame.closest('.photo-card');
            if (card) {
                openLightbox(Number(card.dataset.index) || 0, frame);
            }
        }
    });

    dom.photoGrid.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const frame = e.target.closest('.photo-frame');
        if (!frame) return;
        e.preventDefault();
        const card = frame.closest('.photo-card');
        if (card) {
            openLightbox(Number(card.dataset.index) || 0, frame);
        }
    });

    dom.zipBtn.addEventListener('click', () => triggerHaptic(10));
    if (dom.zipWebBtn) {
        dom.zipWebBtn.addEventListener('click', () => triggerHaptic(10));
    }
    dom.driveBtn.addEventListener('click', () => triggerHaptic(8));

    document.addEventListener('click', (e) => {
        if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        const link = e.target && e.target.closest ? e.target.closest('a[href]') : null;
        if (!link) return;
        if (link.target && link.target !== '_self') return;
        const rawHref = link.getAttribute('href');
        if (rawHref !== '/' && rawHref !== '../' && rawHref !== '/index.html' && !/^\/\?theme=/.test(rawHref)) return;
        e.preventDefault();
        navigateHomeWithShutter('/');
    });

    window.addEventListener('pageshow', (e) => {
        if (e.persisted) {
            resetShutterOverlay();
        }
    });
}

function initKeyboardFocusMode() {
    const setKb = (enabled) => document.documentElement.classList.toggle('keyboard-nav', enabled);
    window.addEventListener('pointerdown', () => setKb(false), { passive: true });
    window.addEventListener('keydown', (e) => {
        if (e.key === 'Tab') setKb(true);
    }, { passive: true });
}

async function loadSession() {
    setVisibleState('loading');

    const params = new URLSearchParams(window.location.search);
    const folderId = (params.get('id') || '').trim();
    state.folderId = folderId;

    if (!folderId) {
        document.title = 'съёмка не указана — ratnejal';
        showError({
            code: 'нет параметра id',
            title: 'не указана ссылка на съёмку.',
            desc: 'откройте полную ссылку, которую прислал фотограф, или напишите в telegram.',
            actions: [
                { label: 'написать @ratnejal', href: 'https://t.me/ratnejal', external: true, primary: true },
                { label: '← на главную', href: '/' }
            ]
        });
        return;
    }

    try {
        const [meta, rootItems] = await Promise.all([
            fetchFolderMetadata(folderId),
            fetchAllFolderItems(folderId)
        ]);

        state.folderName = (meta && meta.name) ? meta.name.trim() : 'съёмка';

        let webFolder = null;
        const zipFiles = [];
        const originals = [];

        rootItems.forEach((item) => {
            if (item.mimeType === 'application/vnd.google-apps.folder') {
                if (!webFolder && item.name && item.name.trim().toLowerCase() === 'web') {
                    webFolder = item;
                }
                return;
            }
            const isZip = item.mimeType === 'application/zip' ||
                item.mimeType === 'application/x-zip-compressed' ||
                /\.zip$/i.test(item.name || '');
            if (isZip) {
                zipFiles.push(item);
                return;
            }
            if (item.mimeType && item.mimeType.startsWith('image/')) {
                originals.push(item);
            }
        });

        originals.sort((a, b) => nameCollator.compare(a.name || '', b.name || ''));

        let webImages = [];
        if (webFolder) {
            try {
                const webItems = await fetchAllFolderItems(webFolder.id);
                webImages = webItems.filter((item) => item.mimeType && item.mimeType.startsWith('image/'));
            } catch (webErr) {
                if (isQuotaError(webErr)) {
                    throw webErr;
                }
            }
        }

        webImages.sort((a, b) => nameCollator.compare(a.name || '', b.name || ''));

        zipFiles.sort((a, b) => (Number(b.size) || 0) - (Number(a.size) || 0));
        state.zipOriginal = zipFiles.length >= 1 ? zipFiles[0] : null;
        state.zipWeb = zipFiles.length >= 2 ? zipFiles[zipFiles.length - 1] : null;
        state.isWebOnly = originals.length === 0 && webImages.length > 0;
        state.photos = state.isWebOnly
            ? buildWebOnlyPhotos(webImages)
            : matchWebFiles(originals, webImages);

        if (!state.photos.length) {
            document.title = `${state.folderName} — ratnejal`;
            const emptyActions = [];
            if (state.zipOriginal) {
                const sizeText = formatFileSize(state.zipOriginal.size);
                emptyActions.push({
                    label: sizeText ? `оригиналы .zip · ${sizeText}` : 'оригиналы .zip',
                    href: buildDriveDownloadUrl(state.zipOriginal.id),
                    external: true,
                    primary: true
                });
            }
            if (state.zipWeb) {
                const webSizeText = formatFileSize(state.zipWeb.size);
                emptyActions.push({
                    label: webSizeText ? `для соцсетей .zip · ${webSizeText}` : 'для соцсетей .zip',
                    href: buildDriveDownloadUrl(state.zipWeb.id),
                    external: true,
                    primary: false
                });
            }
            emptyActions.push({
                label: 'открыть в google диске →',
                href: buildDriveFolderUrl(folderId),
                external: true,
                primary: !state.zipOriginal
            });
            showError({
                code: state.folderName,
                title: 'в папке пока нет фотографий.',
                desc: 'возможно, съёмка ещё загружается или файлы лежат внутри вложенных папок.',
                actions: emptyActions
            });
            return;
        }

        renderGallery();
    } catch (err) {
        if (isQuotaError(err)) {
            document.title = 'лимит google диска — ratnejal';
            showError({
                code: 'лимит google диска',
                title: 'превышена квота запросов к google диску.',
                desc: 'сейчас много обращений к диску — попробуйте обновить страницу чуть позже или откройте папку напрямую.',
                actions: [
                    { label: 'открыть в google диске →', href: buildDriveFolderUrl(folderId), external: true, primary: true },
                    { label: 'повторить', onClick: () => loadSession() }
                ]
            });
            return;
        }

        if (err instanceof DriveApiError && (err.status === 403 || err.status === 404 || err.status === 400)) {
            document.title = 'съёмка не найдена — ratnejal';
            showError({
                code: `ошибка ${err.status}`,
                title: 'папка не найдена или доступ закрыт.',
                desc: 'проверьте ссылку — возможно, съёмка была удалена, перенесена или закрыт общий доступ.',
                actions: [
                    { label: 'открыть в google диске →', href: buildDriveFolderUrl(folderId), external: true, primary: true },
                    { label: 'написать @ratnejal', href: 'https://t.me/ratnejal', external: true },
                    { label: '← на главную', href: '/' }
                ]
            });
            return;
        }

        document.title = 'ошибка загрузки — ratnejal';
        showError({
            code: 'ошибка сети',
            title: 'не удалось загрузить фотографии.',
            desc: 'проверьте подключение к интернету и попробуйте ещё раз, либо откройте папку напрямую на google диске.',
            actions: [
                { label: 'повторить', onClick: () => loadSession(), primary: true },
                { label: 'открыть в google диске →', href: buildDriveFolderUrl(folderId), external: true }
            ]
        });
    }
}

document.addEventListener('DOMContentLoaded', () => {
    dom.shutterEl = document.getElementById('lamellar-shutter');
    dom.shutterGridOverlay = document.getElementById('shutter-pixel-grid-overlay');
    dom.pixelSurface = document.getElementById('webkit-pixel-surface');
    dom.stateLoading = document.getElementById('state-loading');
    dom.stateError = document.getElementById('state-error');
    dom.stateGallery = document.getElementById('state-gallery');
    dom.navCount = document.getElementById('nav-count');
    dom.errorCode = document.getElementById('error-code');
    dom.errorTitle = document.getElementById('error-title');
    dom.errorDesc = document.getElementById('error-desc');
    dom.errorActions = document.getElementById('error-actions');
    dom.sessionTitle = document.getElementById('session-title');
    dom.sessionMeta = document.getElementById('session-meta');
    dom.zipGroup = document.getElementById('zip-actions-group');
    dom.zipBtn = document.getElementById('zip-download-btn');
    dom.zipSize = document.getElementById('zip-size');
    dom.zipWebBtn = document.getElementById('zip-web-download-btn');
    dom.zipWebSize = document.getElementById('zip-web-size');
    dom.driveBtn = document.getElementById('drive-open-btn');
    dom.photoGrid = document.getElementById('photo-grid');
    dom.lightbox = document.getElementById('lightbox');
    dom.lbStage = document.getElementById('lb-stage');
    dom.lbImg = document.getElementById('lb-img');
    dom.lbLoader = document.getElementById('lb-loader');
    dom.lbFilename = document.getElementById('lb-filename');
    dom.lbFilesize = document.getElementById('lb-filesize');
    dom.lbCounter = document.getElementById('lb-counter');
    dom.lbClose = document.getElementById('lb-close');
    dom.lbPrev = document.getElementById('lb-prev');
    dom.lbNext = document.getElementById('lb-next');
    dom.lbDlOriginal = document.getElementById('lb-dl-original');
    dom.lbDlWeb = document.getElementById('lb-dl-web');

    renderXT4ShutterFrame(0);
    initHaptic();
    initKeyboardFocusMode();
    initSteamCards();
    bindGridInteractions();
    bindLightboxInteractions();
    loadSession();
});
