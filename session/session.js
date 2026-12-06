'use strict';

const GOOGLE_API_KEY = 'AIzaSyCYA2FT0BULlMVFgfcALFaopPok1xRXvCI';
const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3/files';
const GRID_THUMB_WIDTH = 800;
const LIGHTBOX_THUMB_WIDTH = 2048;

const state = {
    folderId: '',
    folderName: '',
    photos: [],
    zipFile: null,
    activeDownloads: new Set(),
    lbOpen: false,
    lbIndex: 0,
    lbScale: 1,
    lbPanX: 0,
    lbPanY: 0,
    lbLoadToken: 0,
    lbTriggerEl: null,
    scrollLocked: false,
    loadedHiResUrls: new Set(),
    loadingHiResUrls: new Set()
};

const dom = {};
const nameCollator = new Intl.Collator('ru', { numeric: true, sensitivity: 'base' });
const ua = navigator.userAgent || '';
const IS_IOS = /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const IS_WEBKIT = IS_IOS || (/AppleWebKit/i.test(ua) && !/Chrome|CriOS|Chromium|Edg|OPR|Firefox/i.test(ua));

let hapticLabelEl = null;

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
        return {
            id: orig.id,
            name: orig.name,
            baseName: stripExtension(orig.name) || orig.name,
            size: Number(orig.size) || 0,
            dims,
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

function setVisibleState(mode) {
    dom.stateLoading.classList.toggle('hidden', mode !== 'loading');
    dom.stateError.classList.toggle('hidden', mode !== 'error');
    dom.stateGallery.classList.toggle('hidden', mode !== 'gallery');
    dom.stateLoading.setAttribute('aria-busy', mode === 'loading' ? 'true' : 'false');
}

function showError({ code, title, desc, actions }) {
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

function renderGallery() {
    const title = state.folderName || 'съёмка';
    document.title = `${title} — ratnejal`;
    dom.sessionTitle.textContent = title;

    const count = state.photos.length;
    const hasWeb = state.photos.some((p) => Boolean(p.webFile));
    const metaParts = [`${count} фото`];
    if (hasWeb) {
        metaParts.push('оригиналы и версии для соцсетей');
    } else {
        metaParts.push('оригиналы в полном качестве');
    }
    dom.sessionMeta.textContent = metaParts.join(' · ');
    dom.navCount.textContent = `${count} фото`;

    if (state.zipFile) {
        dom.zipBtn.href = buildDriveDownloadUrl(state.zipFile.id);
        const zipSizeStr = formatFileSize(state.zipFile.size);
        dom.zipSize.textContent = zipSizeStr ? `· ${zipSizeStr}` : '';
        dom.zipBtn.classList.remove('hidden');
    } else {
        dom.zipBtn.classList.add('hidden');
    }

    dom.driveBtn.href = buildDriveFolderUrl(state.folderId);
    dom.driveBtn.classList.remove('hidden');

    dom.photoGrid.innerHTML = '';
    const fragment = document.createDocumentFragment();

    state.photos.forEach((photo, index) => {
        const card = document.createElement('article');
        card.className = 'photo-card';
        card.setAttribute('role', 'listitem');
        card.dataset.index = String(index);

        const frame = document.createElement('div');
        frame.className = 'photo-frame';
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

        frame.appendChild(img);

        const bar = document.createElement('div');
        bar.className = 'photo-bar';

        const nameEl = document.createElement('span');
        nameEl.className = 'photo-name';
        nameEl.textContent = photo.baseName;
        nameEl.title = photo.name;

        const dlGroup = document.createElement('div');
        dlGroup.className = 'photo-dl-group';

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
        fragment.appendChild(card);
    });

    dom.photoGrid.appendChild(fragment);
    setVisibleState('gallery');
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

function updateLightboxSlide() {
    if (!state.photos.length) return;
    const photo = state.photos[state.lbIndex];
    if (!photo) return;

    resetLightboxZoom(true);

    dom.lbFilename.textContent = photo.name;
    dom.lbFilesize.textContent = formatFileSize(photo.size);
    dom.lbCounter.textContent = `${state.lbIndex + 1} / ${state.photos.length}`;

    dom.lbDlOriginal.dataset.fileId = photo.id;
    dom.lbDlOriginal.dataset.fileName = photo.name;
    dom.lbDlOriginal.dataset.idleLabel = '↓ оригинал';
    updateButtonBusyState(dom.lbDlOriginal, state.activeDownloads.has(photo.id), '↓ оригинал');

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
}

function openLightbox(index, triggerEl) {
    if (!state.photos.length) return;
    triggerHaptic(10);

    state.lbTriggerEl = triggerEl || null;
    state.lbIndex = ((index % state.photos.length) + state.photos.length) % state.photos.length;
    state.lbOpen = true;

    lockBodyScroll();
    resetLightboxZoom(false);
    updateLightboxSlide();

    try {
        history.pushState({ sessionLightbox: true }, '', window.location.href);
    } catch (_) {}

    dom.lightbox.classList.add('active');
    dom.lightbox.setAttribute('aria-hidden', 'false');

    if (document.documentElement.classList.contains('keyboard-nav')) {
        requestAnimationFrame(() => dom.lbClose.focus({ preventScroll: true }));
    } else if (document.activeElement && typeof document.activeElement.blur === 'function') {
        document.activeElement.blur();
    }
}

function stepLightbox(delta) {
    if (!state.lbOpen || state.photos.length <= 1) return;
    triggerHaptic(8);
    state.lbIndex = (state.lbIndex + delta + state.photos.length) % state.photos.length;
    updateLightboxSlide();
}

function closeLightbox(fromHistory = false) {
    if (!state.lbOpen) return;
    triggerHaptic(8);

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
    unlockBodyScroll();

    const trigger = state.lbTriggerEl;
    state.lbTriggerEl = null;
    if (trigger && document.body.contains(trigger) && document.documentElement.classList.contains('keyboard-nav')) {
        trigger.focus({ preventScroll: true });
    }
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

    window.addEventListener('resize', () => {
        if (state.lbOpen && state.lbScale > 1.02) {
            applyLightboxTransform(false);
        }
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

        const frame = e.target.closest('.photo-frame');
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
    dom.driveBtn.addEventListener('click', () => triggerHaptic(8));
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
        let zipCandidate = null;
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
                if (!zipCandidate || (Number(item.size) || 0) > (Number(zipCandidate.size) || 0)) {
                    zipCandidate = item;
                }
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

        state.zipFile = zipCandidate;
        state.photos = matchWebFiles(originals, webImages);

        if (!state.photos.length) {
            document.title = `${state.folderName} — ratnejal`;
            const emptyActions = [];
            if (state.zipFile) {
                const sizeText = formatFileSize(state.zipFile.size);
                emptyActions.push({
                    label: sizeText ? `скачать архив (${sizeText})` : 'скачать архив (zip)',
                    href: buildDriveDownloadUrl(state.zipFile.id),
                    external: true,
                    primary: true
                });
            }
            emptyActions.push({
                label: 'открыть в google диске →',
                href: buildDriveFolderUrl(folderId),
                external: true,
                primary: !state.zipFile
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
    dom.zipBtn = document.getElementById('zip-download-btn');
    dom.zipSize = document.getElementById('zip-size');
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

    initHaptic();
    initKeyboardFocusMode();
    bindGridInteractions();
    bindLightboxInteractions();
    loadSession();
});
