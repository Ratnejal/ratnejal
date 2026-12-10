(function() {
    'use strict';

    const VALID_THEMES = new Set(['hello_kitty', 'kuromi', 'halloween', 'fluttershy', 'new_year', 'angel']);
    const params = new URLSearchParams(window.location.search);
    const theme = (params.get('theme') || '').trim().toLowerCase();
    if (!VALID_THEMES.has(theme)) return;

    document.documentElement.setAttribute('data-theme', theme);

    const isSessionPage = Boolean(document.getElementById('session-app'));
    const prefersReducedMotion = () => Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    const DPR = Math.min(window.devicePixelRatio || 1, window.innerWidth < 640 ? 1.5 : 2);
    const SESSION_SEED = Math.floor(Math.random() * 1000000);

    const state = {
        theme,
        pointerX: window.innerWidth * 0.5,
        pointerY: window.innerHeight * 0.5,
        pointerVx: 0,
        pointerVy: 0,
        pointerActive: false,
        eyesDirty: true,
        cachedIrises: [],
        faviconLink: null,
        faviconCanvas: null,
        lastFaviconKey: '',
        lastFaviconTs: 0,
        rafId: null,
        angelAudioCtx: null,
        angelAudioGain: null,
        angelAudioOn: false,
        angelGlitchTimer: null,
        strands: [],
        strandMap: new WeakMap(),
        drifts: new Map(),
        flakes: [],
        puffs: [],
        backCanvas: null,
        frontCanvas: null,
        backCtx: null,
        frontCtx: null,
        lastFrameTs: 0
    };

    const FAVICON_COLORS = {
        hello_kitty: { bg: '#FFF6F9', fg: '#E57AA3', dot: '#E57AA3' },
        kuromi: { bg: '#0E0C11', fg: '#E87AAF', dot: '#E87AAF' },
        halloween: { bg: '#0F0D11', fg: '#FF7F2A', dot: '#FF7F2A' },
        fluttershy: { bg: '#FFFDF1', fg: '#E07FA8', dot: '#E07FA8' },
        new_year: { bg: '#F5F9FE', fg: '#3A78B5', dot: '#3A78B5' },
        angel: { bg: '#F6F3E7', fg: '#1A1817', dot: '#7A151D' }
    };

    function renderFaviconDataUrl(bg, fg, dot, dx, dy) {
        if (!state.faviconCanvas) {
            state.faviconCanvas = document.createElement('canvas');
            state.faviconCanvas.width = 32;
            state.faviconCanvas.height = 32;
        }
        const ctx = state.faviconCanvas.getContext('2d');
        if (!ctx) return '';
        ctx.imageSmoothingEnabled = false;
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, 32, 32);

        const rects = [
            [1, 1, 4, 1], [1, 2, 1, 3],
            [11, 1, 4, 1], [14, 2, 1, 3],
            [1, 11, 1, 4], [2, 14, 3, 1],
            [14, 11, 1, 4], [11, 14, 3, 1],
            [5, 4, 6, 1], [4, 5, 1, 6],
            [11, 5, 1, 6], [5, 11, 6, 1]
        ];
        ctx.fillStyle = fg;
        for (let i = 0; i < rects.length; i++) {
            const r = rects[i];
            ctx.fillRect(r[0] * 2, r[1] * 2, r[2] * 2, r[3] * 2);
        }
        ctx.fillStyle = dot;
        const dotX = Math.max(10, Math.min(18, 14 + (dx || 0)));
        const dotY = Math.max(10, Math.min(18, 14 + (dy || 0)));
        ctx.fillRect(dotX, dotY, 4, 4);
        return state.faviconCanvas.toDataURL('image/png');
    }

    function applyFavicon(dx, dy) {
        const cfg = FAVICON_COLORS[theme];
        if (!cfg) return;
        const key = `${dx || 0},${dy || 0}`;
        const now = performance.now();
        if (key === state.lastFaviconKey) return;
        if (state.lastFaviconKey && now - state.lastFaviconTs < 95) return;
        state.lastFaviconKey = key;
        state.lastFaviconTs = now;

        const dataUrl = renderFaviconDataUrl(cfg.bg, cfg.fg, cfg.dot, dx || 0, dy || 0);
        if (!dataUrl) return;

        if (!state.faviconLink) {
            document.querySelectorAll('link[rel="icon"], link[rel="shortcut icon"]').forEach((el) => el.remove());
            const link = document.createElement('link');
            link.rel = 'icon';
            link.type = 'image/png';
            link.sizes = '32x32';
            document.head.appendChild(link);
            state.faviconLink = link;
        }
        state.faviconLink.href = dataUrl;
    }

    function appendThemeToHref(href) {
        if (!href) return href;
        try {
            const url = new URL(href, window.location.origin);
            if (url.origin !== window.location.origin) return href;
            url.searchParams.set('theme', theme);
            return url.pathname + url.search + url.hash;
        } catch (_) {
            return href;
        }
    }

    function seededRand(salt) {
        let x = ((salt + 1) * 374761393 + SESSION_SEED * 668265263) >>> 0;
        x = ((x ^ (x >>> 13)) * 1274126177) >>> 0;
        x = (x ^ (x >>> 16)) >>> 0;
        return x / 4294967296;
    }

    function createCardProjector(frame, now) {
        const isTilted = frame.classList.contains('tilt-active');
        const isTransitioning = Boolean(frame._tiltEndTs && now < frame._tiltEndTs);
        if (!isTilted && !isTransitioning) {
            const r = frame.getBoundingClientRect();
            return {
                rect: r,
                isTilted: false,
                project(u, v) {
                    return { x: r.left + u * r.width, y: r.top + v * r.height };
                }
            };
        }
        const tf = window.getComputedStyle(frame).transform;
        const has3d = tf && tf !== 'none';
        const r = (has3d && frame._restRect) ? frame._restRect : frame.getBoundingClientRect();
        if (!has3d) {
            return {
                rect: r,
                isTilted: false,
                project(u, v) {
                    return { x: r.left + u * r.width, y: r.top + v * r.height };
                }
            };
        }
        const cx = r.left + r.width * 0.5;
        const cy = r.top + r.height * 0.5;
        let mat = null;
        if (typeof DOMMatrix === 'function') {
            try {
                mat = new DOMMatrix(tf);
            } catch (_) {}
        }
        if (mat) {
            return {
                rect: r,
                isTilted: true,
                project(u, v) {
                    const x = (u - 0.5) * r.width;
                    const y = (v - 0.5) * r.height;
                    const pt = mat.transformPoint(new DOMPoint(x, y, 0, 1));
                    const w = pt.w || 1;
                    return { x: cx + pt.x / w, y: cy + pt.y / w };
                }
            };
        }
        const ry = ((Number(frame._tiltY) || 0) * Math.PI) / 180;
        const rx = ((Number(frame._tiltX) || 0) * Math.PI) / 180;
        const cosY = Math.cos(ry);
        const sinY = Math.sin(ry);
        const cosX = Math.cos(rx);
        const sinX = Math.sin(rx);
        return {
            rect: r,
            isTilted: true,
            project(u, v) {
                const sx = (u - 0.5) * r.width * 1.025;
                const sy = ((v - 0.5) * r.height - 3) * 1.025;
                const x1 = sx * cosY;
                const z1 = -sx * sinY;
                const y2 = sy * cosX - z1 * sinX;
                const z2 = sy * sinX + z1 * cosX;
                const p = 1000 / Math.max(120, 1000 - z2);
                return { x: cx + x1 * p, y: cy + y2 * p };
            }
        };
    }

    function swapHeroPortraitCutout() {
        if (isSessionPage) return;
        const heroImg = document.getElementById('hero-me-photo');
        if (!heroImg) return;
        const isDarkTheme = theme === 'kuromi' || theme === 'halloween';
        const cutoutUrl = isDarkTheme ? '/photos/me_back-dark.webp' : '/photos/me_back.webp';
        const pic = heroImg.closest('picture');
        if (pic) {
            pic.querySelectorAll('source').forEach((s) => {
                if (s.srcset !== cutoutUrl) s.srcset = cutoutUrl;
            });
        }
        if (!heroImg.src.endsWith(cutoutUrl)) {
            heroImg.src = cutoutUrl;
        }
    }

    function createAngelEyeHtml() {
        return `<span class="theme-angel-eye"><span class="theme-angel-aperture"><img class="theme-angel-iris" src="/assets/themes/angel-iris.png?v=6" data-eye-iris="1" data-max-x="11.5" data-max-y="3.4" data-cx-frac="0.5" data-cy-frac="0.5" alt=""></span><img class="theme-angel-shell" src="/assets/themes/angel-eye-frame.png?v=6" width="38" height="15" alt=""></span>`;
    }

    function buildBrandIconHtml() {
        if (theme === 'hello_kitty') return '<img src="/assets/themes/hello-kitty-logo.png?v=9" width="30" height="20" alt="">';
        if (theme === 'kuromi') return '<img src="/assets/themes/kuromi-logo.png?v=9" width="28" height="26" alt="">';
        if (theme === 'halloween') return '<img src="/assets/themes/halloween-pumpkin.png?v=9" width="24" height="24" alt="">';
        if (theme === 'fluttershy') return '<img src="/assets/themes/fluttershy-cutiemark.png?v=9" width="28" height="23" alt="">';
        if (theme === 'new_year') return '<img src="/assets/themes/new-year-snowflake.png?v=9" width="24" height="24" alt="">';
        if (theme === 'angel') {
            return '<span class="theme-angel-wings"><span class="theme-angel-aperture"><img class="theme-angel-iris" src="/assets/themes/angel-iris.png?v=6" data-eye-iris="1" data-max-x="5.0" data-max-y="2.1" data-cx-frac="0.49" data-cy-frac="0.589" alt=""></span><img class="theme-angel-shell" src="/assets/themes/angel-wings.png?v=6" width="36" height="33" alt=""></span>';
        }
        return '';
    }

    function injectBrandUI() {
        swapHeroPortraitCutout();
        if (isSessionPage) {
            const brandLink = document.querySelector('.brand-link');
            if (brandLink && !brandLink.querySelector('.theme-brand-icon')) {
                const text = brandLink.textContent.trim();
                brandLink.innerHTML = `<span class="theme-brand-wrap"><span class="theme-brand-icon">${buildBrandIconHtml()}</span><span>${text}</span></span>`;
            }
            if (theme === 'angel') {
                const navCount = document.getElementById('nav-count');
                if (navCount && navCount.textContent.trim() === 'материалы съёмки') {
                    navCount.textContent = 'материалы исследования';
                }
                const heading = document.querySelector('.session-heading');
                if (heading && !heading.querySelector('.theme-angel-path')) {
                    const pathEl = document.createElement('p');
                    pathEl.className = 'theme-angel-path';
                    pathEl.textContent = '\\\\AE-SRV04\\LAB_ARCHIVE\\SPECIMEN_04\\OPTICAL_CAPTURES\\LOG_09';
                    heading.insertBefore(pathEl, heading.firstChild);
                }
                injectAngelSessionAudioButton();
            }
            if (theme === 'halloween') {
                const footer = document.querySelector('.session-footer');
                if (footer && !document.querySelector('.theme-cat-egg')) {
                    const egg = document.createElement('div');
                    egg.className = 'theme-cat-egg';
                    egg.setAttribute('aria-hidden', 'true');
                    egg.innerHTML = '<img src="/assets/themes/halloween-cat.png?v=9" width="46" height="66" alt="">';
                    footer.parentNode.insertBefore(egg, footer);
                }
            }
            document.querySelectorAll('a[href="/"], a[href="../"], a[href="/index.html"]').forEach((a) => {
                a.href = appendThemeToHref(a.getAttribute('href'));
            });
        } else {
            document.querySelectorAll('#page-portraits h2[data-editable-text="portraitsTitle"], #page-reportage h2[data-editable-text="reportageTitle"]').forEach((h2) => {
                if (h2.querySelector('.theme-brand-icon')) return;
                const text = h2.textContent.trim();
                h2.innerHTML = `<span class="theme-section-title-wrap"><span class="theme-brand-icon">${buildBrandIconHtml()}</span><span>${text}</span></span>`;
            });
            if (theme === 'angel') {
                injectAngelHomeAudioButton();
            }
            if (theme === 'halloween') {
                document.querySelectorAll('.gallery-footer').forEach((footer) => {
                    if (footer.previousElementSibling && footer.previousElementSibling.classList.contains('theme-cat-egg')) return;
                    const egg = document.createElement('div');
                    egg.className = 'theme-cat-egg';
                    egg.setAttribute('aria-hidden', 'true');
                    egg.innerHTML = '<img src="/assets/themes/halloween-cat.png?v=9" width="46" height="66" alt="">';
                    footer.parentNode.insertBefore(egg, footer);
                });
            }
        }
        if (theme === 'angel' && !document.querySelector('.angel-crt-overlay')) {
            const crt = document.createElement('div');
            crt.className = 'angel-crt-overlay';
            crt.setAttribute('aria-hidden', 'true');
            document.body.appendChild(crt);
        }
    }

    function getActiveGalleryFrames() {
        if (isSessionPage) {
            const gallery = document.getElementById('state-gallery');
            if (!gallery || gallery.classList.contains('hidden')) return [];
            return Array.from(document.querySelectorAll('#photo-grid .photo-frame'));
        }
        const activeView = document.querySelector('.page-view:not(.hidden)');
        if (!activeView || activeView.id === 'page-home') return [];
        return Array.from(activeView.querySelectorAll('.sortable-photo-item'));
    }

    function getGalleryScrollMetrics(frames) {
        const scrollY = window.scrollY || 0;
        const vh = Math.max(400, window.innerHeight || 800);
        let minDocY = Infinity;
        let maxDocY = 0;
        const docYs = frames.map((f) => {
            const r = f.getBoundingClientRect();
            const dy = r.top + scrollY;
            if (dy < minDocY) minDocY = dy;
            if (dy + r.height > maxDocY) maxDocY = dy + r.height;
            return dy;
        });
        if (!Number.isFinite(minDocY)) minDocY = 0;
        const totalSpan = Math.max(1, maxDocY - minDocY);
        const startOffset = Math.min(vh * 1.85, Math.max(vh * 0.72, totalSpan * 0.34));
        return { minDocY, totalSpan, startOffset, docYs };
    }

    function decorateCards() {
        const frames = getActiveGalleryFrames();

        if (theme === 'new_year') {
            if (frames.length) {
                syncDriftCards(frames);
            } else if (!isSessionPage) {
                const homeCards = [document.getElementById('card-portraits'), document.getElementById('card-reportage')].filter(Boolean);
                syncDriftCards(homeCards);
            }
        }

        if (!frames.length) {
            state.strands = [];
            return;
        }

        if (theme === 'hello_kitty' || theme === 'kuromi' || theme === 'angel') {
            const metrics = theme === 'angel' ? getGalleryScrollMetrics(frames) : null;
            const allCorners = ['pos-tl', 'pos-tr', 'pos-bl', 'pos-br'];
            const topCorners = ['pos-tl', 'pos-tr'];
            let angelEyesPlaced = 0;

            frames.forEach((frame, idx) => {
                if (frame.dataset.themeDecoDone === '1') return;
                frame.dataset.themeDecoDone = '1';

                let prob = 0.38;
                if (theme === 'angel' && metrics) {
                    const relY = metrics.docYs[idx] - metrics.minDocY;
                    if (relY < metrics.startOffset) {
                        prob = 0;
                    } else {
                        const rem = Math.max(1, metrics.totalSpan - metrics.startOffset);
                        const p = Math.min(1, (relY - metrics.startOffset) / rem);
                        prob = 0.18 + p * 0.27;
                    }
                }

                const roll = seededRand(idx * 31 + 17);
                let hit = roll < prob;
                if (theme === 'angel' && !hit && metrics && (metrics.docYs[idx] - metrics.minDocY) >= metrics.startOffset && idx >= frames.length - 3 && angelEyesPlaced === 0) {
                    hit = true;
                }
                if (!hit) return;

                if (theme === 'angel') angelEyesPlaced += 1;

                const cornerPool = theme === 'hello_kitty' ? topCorners : allCorners;
                const sideClass = cornerPool[Math.floor(seededRand(idx * 53 + 9) * cornerPool.length)];
                const el = document.createElement('div');
                el.className = `theme-corner-ornament ${sideClass}${theme === 'angel' ? ' is-eye' : ''}`;
                el.setAttribute('aria-hidden', 'true');
                if (theme === 'hello_kitty') {
                    el.innerHTML = '<img src="/assets/themes/hello-kitty-bow.png?v=9" width="26" height="18" alt="">';
                } else if (theme === 'kuromi') {
                    el.innerHTML = '<img src="/assets/themes/kuromi-skull.png?v=9" width="23" height="21" alt="">';
                } else {
                    el.innerHTML = createAngelEyeHtml();
                }
                frame.appendChild(el);
            });
        }

        if (theme === 'fluttershy') {
            decorateFluttershy(frames);
        }

        if (theme === 'halloween' || theme === 'angel') {
            rebuildStrands(frames);
        }
    }

    function onTiltChange(frame, active) {
        if (!frame) return;
        frame._tiltEndTs = active ? 0 : (performance.now() + 240);
        if (theme === 'angel') {
            state.eyesDirty = true;
        }
        if (theme === 'fluttershy') {
            if (frame._flutPeeker) {
                frame._flutPeeker.classList.toggle('is-hidden', Boolean(active));
            }
            const card = frame.closest('.photo-card');
            if (card) {
                const peeker = card.querySelector('.theme-flut-peeker');
                if (peeker) peeker.classList.toggle('is-hidden', Boolean(active));
            }
        }
    }

    function decorateFluttershy(frames) {
        const mobile = window.innerWidth < 640;
        const vw = window.innerWidth;
        if (isSessionPage) {
            const rows = Array.from(document.querySelectorAll('#photo-grid .photo-row'));
            let globalIdx = 0;
            rows.forEach((row) => {
                const cards = Array.from(row.querySelectorAll('.photo-card'));
                cards.forEach((card, posInRow) => {
                    const idx = globalIdx++;
                    const existing = card.querySelector('.theme-flut-peeker');
                    if (existing) existing.remove();
                    const hit = seededRand(idx * 29 + 7) < 0.28;
                    if (!hit) return;
                    let side = 'top';
                    if (!mobile && cards.length >= 2) {
                        if (posInRow === 0 && seededRand(idx * 17 + 3) < 0.45) side = 'left';
                        else if (posInRow === cards.length - 1 && seededRand(idx * 19 + 5) < 0.45) side = 'right';
                    }
                    const img = document.createElement('img');
                    img.className = `theme-flut-peeker side-${side}`;
                    img.alt = '';
                    img.setAttribute('aria-hidden', 'true');
                    img.decoding = 'async';
                    img.src = `/assets/themes/fluttershy-${side}.png?v=9`;
                    card.insertBefore(img, card.firstChild);
                });
            });
        } else {
            const activeView = document.querySelector('.page-view:not(.hidden)');
            if (!activeView || activeView.id === 'page-home') return;
            let layer = activeView.querySelector('.theme-flut-layer');
            if (!layer) {
                layer = document.createElement('div');
                layer.className = 'theme-flut-layer';
                layer.setAttribute('aria-hidden', 'true');
                activeView.appendChild(layer);
            }
            layer.innerHTML = '';
            const viewRect = activeView.getBoundingClientRect();
            frames.forEach((frame, idx) => {
                const hit = seededRand(idx * 29 + 7) < 0.28;
                if (!hit) return;
                const fr = frame.getBoundingClientRect();
                if (fr.width <= 0 || fr.height <= 0) return;
                const relLeft = fr.left - viewRect.left;
                const relTop = fr.top - viewRect.top;
                let side = 'top';
                if (!mobile) {
                    if (fr.left < vw * 0.16 && seededRand(idx * 17 + 3) < 0.45) side = 'left';
                    else if ((vw - fr.right) < vw * 0.16 && seededRand(idx * 19 + 5) < 0.45) side = 'right';
                }
                const img = document.createElement('img');
                img.className = `theme-flut-peeker side-${side}`;
                img.alt = '';
                img.decoding = 'async';
                img.src = `/assets/themes/fluttershy-${side}.png?v=9`;
                if (side === 'top') {
                    img.style.left = `${Math.round(relLeft + Math.min(28, fr.width * 0.16))}px`;
                    img.style.top = `${Math.round(relTop - 31)}px`;
                } else if (side === 'left') {
                    img.style.left = `${Math.round(relLeft - 26)}px`;
                    img.style.top = `${Math.round(relTop + fr.height * 0.22)}px`;
                } else {
                    img.style.left = `${Math.round(relLeft + fr.width - 8)}px`;
                    img.style.top = `${Math.round(relTop + fr.height * 0.24)}px`;
                }
                if (frame.classList.contains('tilt-active')) {
                    img.classList.add('is-hidden');
                }
                layer.appendChild(img);
                if (!frame._flutBound) {
                    frame._flutBound = true;
                    frame.addEventListener('mouseenter', () => {
                        if (frame._flutPeeker) frame._flutPeeker.classList.add('is-hidden');
                    }, { passive: true });
                    frame.addEventListener('mouseleave', () => {
                        if (frame._flutPeeker && !frame.classList.contains('tilt-active')) {
                            frame._flutPeeker.classList.remove('is-hidden');
                        }
                    }, { passive: true });
                }
                frame._flutPeeker = img;
            });
        }
    }

    function ensureFxCanvases() {
        if (theme === 'new_year') {
            if (!state.backCanvas) {
                state.backCanvas = document.createElement('canvas');
                state.backCanvas.className = 'theme-fx-canvas theme-fx-back';
                state.backCanvas.setAttribute('aria-hidden', 'true');
                document.body.insertBefore(state.backCanvas, document.body.firstChild);
                state.backCtx = state.backCanvas.getContext('2d', { alpha: true });
            }
            if (!state.frontCanvas) {
                state.frontCanvas = document.createElement('canvas');
                state.frontCanvas.className = 'theme-fx-canvas theme-fx-front';
                state.frontCanvas.setAttribute('aria-hidden', 'true');
                document.body.appendChild(state.frontCanvas);
                state.frontCtx = state.frontCanvas.getContext('2d', { alpha: true });
            }
        } else if (theme === 'halloween' || theme === 'angel') {
            if (!state.frontCanvas) {
                state.frontCanvas = document.createElement('canvas');
                state.frontCanvas.className = 'theme-fx-canvas theme-fx-front';
                state.frontCanvas.setAttribute('aria-hidden', 'true');
                document.body.appendChild(state.frontCanvas);
                state.frontCtx = state.frontCanvas.getContext('2d', { alpha: true });
            }
        }
        resizeFxCanvases();
    }

    function resizeFxCanvases() {
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        [state.backCanvas, state.frontCanvas].forEach((cv) => {
            if (!cv) return;
            const w = Math.max(1, Math.round(vw * DPR));
            const h = Math.max(1, Math.round(vh * DPR));
            if (cv.width !== w || cv.height !== h) {
                cv.width = w;
                cv.height = h;
            }
        });
    }

    function rebuildStrands(frames) {
        const vw = window.innerWidth;
        const vh = Math.max(400, window.innerHeight || 800);
        const maxMargin = Math.min(125, Math.max(76, vw * 0.12));
        const metrics = theme === 'angel' ? getGalleryScrollMetrics(frames) : null;
        const nextList = [];
        let angelFleshCount = 0;

        frames.forEach((frame, idx) => {
            const r = frame.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return;
            const leftDist = r.left;
            const rightDist = vw - r.right;
            const canLeft = leftDist >= 8 && leftDist <= maxMargin;
            const canRight = rightDist >= 8 && rightDist <= maxMargin;
            if (!canLeft && !canRight) return;

            const makeEntry = (side, salt) => {
                let existingMap = state.strandMap.get(frame);
                if (!existingMap) {
                    existingMap = {};
                    state.strandMap.set(frame, existingMap);
                }
                if (existingMap[side]) return existingMap[side];
                const entry = {
                    frame,
                    side,
                    yRatio: 0.24 + seededRand(salt + 11) * 0.52,
                    armed: false,
                    anchorY: null,
                    maxStretch: Math.max(260, vh * (0.42 + seededRand(salt + 19) * 0.16)),
                    snapped: false,
                    snapTime: 0,
                    clearedAt: 0,
                    gone: false,
                    phase: seededRand(salt + 5) * Math.PI * 2,
                    droop: 34 + seededRand(salt + 23) * 24
                };
                existingMap[side] = entry;
                if (!frame._strandClickBound) {
                    frame._strandClickBound = true;
                    frame.addEventListener('click', () => {
                        const m = state.strandMap.get(frame);
                        if (!m) return;
                        const now = performance.now();
                        Object.values(m).forEach((st) => {
                            if (st.snapped && !st.gone && !st.clearedAt) {
                                st.clearedAt = now;
                            }
                        });
                    }, { passive: true });
                }
                return entry;
            };

            const existingMap = state.strandMap.get(frame);
            const sides = [];
            if (canLeft) sides.push('left');
            if (canRight) sides.push('right');

            sides.forEach((side, sIdx) => {
                if (existingMap && existingMap[side]) {
                    nextList.push(existingMap[side]);
                    return;
                }
                const salt = idx * 47 + sIdx * 13 + 3;
                let chance = 0.68;
                if (theme === 'angel' && metrics) {
                    const relY = metrics.docYs[idx] - metrics.minDocY;
                    if (relY < metrics.startOffset) {
                        chance = 0;
                    } else {
                        const rem = Math.max(1, metrics.totalSpan - metrics.startOffset);
                        const p = Math.min(1, (relY - metrics.startOffset) / rem);
                        chance = 0.28 + p * 0.26;
                    }
                }
                let hit = seededRand(salt) < chance;
                if (theme === 'angel' && !hit && metrics && (metrics.docYs[idx] - metrics.minDocY) >= metrics.startOffset && idx >= frames.length - 3 && angelFleshCount === 0) {
                    hit = true;
                }
                if (hit) {
                    if (theme === 'angel') angelFleshCount += 1;
                    nextList.push(makeEntry(side, salt));
                }
            });
        });
        state.strands = nextList;
    }

    function drawPixelCurve(ctx, x0, y0, cx, cy, x1, y1, step, size, color) {
        ctx.fillStyle = color;
        const dist = Math.hypot(x1 - x0, y1 - y0);
        const steps = Math.max(12, Math.ceil(dist / Math.max(0.75, step)));
        const sz = Math.max(1, Math.round(size));
        const half = Math.floor(sz * 0.5);
        let prevX = -9999;
        let prevY = -9999;
        for (let i = 0; i <= steps; i++) {
            const t = i / steps;
            const u = 1 - t;
            const px = Math.round(u * u * x0 + 2 * u * t * cx + t * t * x1);
            const py = Math.round(u * u * y0 + 2 * u * t * cy + t * t * y1);
            if (px !== prevX || py !== prevY) {
                ctx.fillRect(px - half, py - half, sz, sz);
                prevX = px;
                prevY = py;
            }
        }
    }

    function drawPixelBlob(ctx, x, y, r, fill, hi) {
        const rx = Math.round(x);
        const ry = Math.round(y);
        const rad = Math.max(1, Math.round(r));
        ctx.fillStyle = fill;
        ctx.fillRect(rx - rad, ry - Math.max(1, rad - 1), rad * 2, Math.max(2, rad * 2 - 2));
        ctx.fillRect(rx - Math.max(1, rad - 1), ry - rad, Math.max(2, rad * 2 - 2), rad * 2);
        if (hi && rad >= 2) {
            ctx.fillStyle = hi;
            ctx.fillRect(rx - rad + 1, ry - rad + 1, Math.max(1, rad - 1), Math.max(1, rad - 1));
        }
    }

    function quadPt(x0, y0, cx, cy, x1, y1, t) {
        const u = 1 - t;
        return {
            x: u * u * x0 + 2 * u * t * cx + t * t * x1,
            y: u * u * y0 + 2 * u * t * cy + t * t * y1
        };
    }

    function renderStrandsFrame(now) {
        const ctx = state.frontCtx;
        if (!ctx || !state.frontCanvas) return;
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
        ctx.imageSmoothingEnabled = false;
        ctx.clearRect(0, 0, vw, vh);

        if (document.body.classList.contains('lb-open') || document.body.classList.contains('mobile-lightbox-open')) {
            return;
        }

        const isHalloween = theme === 'halloween';
        const maxSpan = Math.min(155, Math.max(96, vw * 0.145));

        for (let i = 0; i < state.strands.length; i++) {
            const st = state.strands[i];
            if (st.gone) continue;
            if (!document.body.contains(st.frame)) continue;
            const proj = createCardProjector(st.frame, now);
            const restR = proj.rect;
            const isTilted = proj.isTilted;
            if (restR.width <= 0 || restR.height <= 0) continue;
            if (restR.bottom < -120 || restR.top > vh + 120) continue;

            const uSide = st.side === 'left' ? 0 : 1;
            const edgeX = st.side === 'left' ? 0 : vw;
            const midPt = proj.project(uSide, st.yRatio);
            const spanX = Math.abs(midPt.x - edgeX);
            if (spanX < 4 || spanX > maxSpan) continue;

            const attachY = midPt.y;

            if (!st.armed) {
                if (attachY > vh * 0.72) {
                    st.anchorY = attachY;
                } else if (attachY >= 24) {
                    st.armed = true;
                    st.anchorY = attachY;
                } else {
                    continue;
                }
            }

            if (st.anchorY === null) continue;

            if (!st.snapped) {
                const dy = attachY - st.anchorY;
                const stretch = Math.abs(dy);
                const canSnapHere = attachY <= vh * 0.56 || dy > 0;
                if (st.armed && canSnapHere && stretch > st.maxStretch) {
                    st.snapped = true;
                    st.snapTime = now;
                } else {
                    const tension = Math.min(1, stretch / st.maxStretch);
                    if (isHalloween) {
                        const pxSize = 1.5;
                        const dv = Math.min(0.14, 28 / Math.max(120, restR.height));
                        const pA0 = proj.project(uSide, Math.max(0.05, st.yRatio - dv));
                        const pB0 = midPt;
                        const pC0 = proj.project(uSide, Math.min(0.95, st.yRatio + dv));
                        const sag = (1 - tension) * 14;
                        const dir = st.side === 'left' ? -1 : 1;
                        const midX = (pB0.x + edgeX) * 0.5;
                        const cAy = (pA0.y + st.anchorY) * 0.5 + sag * 0.7;
                        const cBy = (pB0.y + st.anchorY) * 0.5 + sag;
                        const cCy = (pC0.y + st.anchorY) * 0.5 + sag * 1.25;
                        const cX = midX - dir * spanX * 0.08;
                        const alpha = (0.76 - tension * 0.16).toFixed(3);
                        const webCol = `rgba(236, 229, 220, ${alpha})`;
                        const rungCol = `rgba(236, 229, 220, ${(0.56 - tension * 0.14).toFixed(3)})`;

                        drawPixelCurve(ctx, pA0.x, pA0.y, cX, cAy, edgeX, st.anchorY, 2, pxSize, webCol);
                        drawPixelCurve(ctx, pB0.x, pB0.y, cX, cBy, edgeX, st.anchorY, 2, pxSize, webCol);
                        drawPixelCurve(ctx, pC0.x, pC0.y, cX, cCy, edgeX, st.anchorY, 2, pxSize, webCol);

                        const rungs = [0.2, 0.4, 0.6, 0.8];
                        for (let k = 0; k < rungs.length; k++) {
                            const t = rungs[k];
                            const pA = quadPt(pA0.x, pA0.y, cX, cAy, edgeX, st.anchorY, t);
                            const pB = quadPt(pB0.x, pB0.y, cX, cBy, edgeX, st.anchorY, t);
                            const pC = quadPt(pC0.x, pC0.y, cX, cCy, edgeX, st.anchorY, t);
                            const bow = dir * Math.max(3, spanX * 0.06 * (1 - t));
                            drawPixelCurve(ctx, pA.x, pA.y, (pA.x + pB.x) * 0.5 + bow, (pA.y + pB.y) * 0.5, pB.x, pB.y, 2, pxSize, rungCol);
                            drawPixelCurve(ctx, pB.x, pB.y, (pB.x + pC.x) * 0.5 + bow, (pB.y + pC.y) * 0.5, pC.x, pC.y, 2, pxSize, rungCol);
                        }
                    } else {
                        const strandsSpec = [
                            { col: '#48080F', w: 3, off: -4.8, amp: 1.0 },
                            { col: '#7A151D', w: 2, off: -2.6, amp: -0.8 },
                            { col: '#DEC38E', w: 2, off: -1.1, amp: 0.7 },
                            { col: '#9B212B', w: 3, off: 0.4, amp: -0.9 },
                            { col: '#C9968E', w: 1, off: 1.9, amp: 1.1 },
                            { col: '#600E16', w: 2, off: 3.2, amp: -0.6 },
                            { col: '#B22E39', w: 1, off: 4.8, amp: 0.8 }
                        ];
                        const sag = (1 - tension) * 14;
                        const wave = Math.sin(now * 0.0024 + st.phase) * (1.8 * (1 - tension));
                        const dvScale = 1 / Math.max(120, restR.height);
                        for (let s = 0; s < strandsSpec.length; s++) {
                            const sp = strandsSpec[s];
                            const vPt = Math.max(0.04, Math.min(0.96, st.yRatio + sp.off * dvScale));
                            const rootPt = proj.project(uSide, vPt);
                            const midX = (rootPt.x + edgeX) * 0.5;
                            const py1 = st.anchorY + sp.off * 0.72;
                            const pcy = (rootPt.y + py1) * 0.5 + sag + sp.off * (0.28 * (1 - tension * 0.65)) + wave * sp.amp;
                            drawPixelCurve(ctx, rootPt.x, rootPt.y, midX, pcy, edgeX, py1, 0.85, sp.w, sp.col);
                            if (s === 1 || s === 2 || s === 3 || s === 5) {
                                const nt = 0.2 + ((s * 0.19 + st.phase * 0.11) % 0.62);
                                const np = quadPt(rootPt.x, rootPt.y, midX, pcy, edgeX, py1, nt);
                                if (s === 2) {
                                    drawPixelBlob(ctx, np.x, np.y, 3, '#E8D19E', '#F8EED0');
                                    drawPixelBlob(ctx, np.x + 3, np.y + 1, 2, '#D7BA80', null);
                                } else if (s === 3) {
                                    drawPixelBlob(ctx, np.x, np.y, 3, '#7E161F', '#B6343F');
                                } else {
                                    drawPixelBlob(ctx, np.x, np.y, 2, s === 5 ? '#E2C894' : '#580C13', null);
                                }
                            }
                        }
                    }
                    continue;
                }
            }

            if (st.snapped) {
                if (isTilted && !st.clearedAt) {
                    st.clearedAt = now;
                }
                const elapsed = now - st.snapTime;
                let alpha = Math.max(0, 1 - elapsed / 2600);
                if (st.clearedAt) {
                    const clearElapsed = now - st.clearedAt;
                    alpha = Math.min(alpha, Math.max(0, 1 - clearElapsed / 220));
                }
                if (alpha <= 0.02) {
                    st.gone = true;
                    continue;
                }
                const dir = st.side === 'left' ? -1 : 1;
                const sway = Math.sin(now * 0.005 + st.phase) * 7 * alpha;
                const dropProgress = Math.min(1, elapsed / 480);
                const len = Math.min(st.droop, spanX * 0.62) * (0.45 + 0.55 * dropProgress);
                const tipX = midPt.x + dir * (10 + len * 0.35) + sway;
                const tipY = midPt.y + len * 1.15;

                if (isHalloween) {
                    const col = `rgba(236, 229, 220, ${(alpha * 0.68).toFixed(3)})`;
                    const dv = Math.min(0.08, 14 / Math.max(120, restR.height));
                    [-dv, 0, dv].forEach((off, idxOff) => {
                        const rp = proj.project(uSide, Math.max(0.04, Math.min(0.96, st.yRatio + off)));
                        drawPixelCurve(ctx, rp.x, rp.y, rp.x + dir * 8 + sway * 0.5, rp.y + len * 0.55, tipX + idxOff * dir * 2, tipY + (idxOff - 1) * 4, 2, 1.5, col);
                    });
                } else {
                    const baseSpec = [
                        { rgb: [72, 8, 15], w: 3 },
                        { rgb: [122, 21, 29], w: 2 },
                        { rgb: [222, 195, 142], w: 2 },
                        { rgb: [155, 33, 43], w: 2 },
                        { rgb: [201, 150, 142], w: 1 },
                        { rgb: [96, 14, 22], w: 2 }
                    ];
                    const dvStep = Math.min(0.014, 2.0 / Math.max(120, restR.height));
                    baseSpec.forEach((sp, k) => {
                        const rp = proj.project(uSide, Math.max(0.04, Math.min(0.96, st.yRatio + (k - 2.5) * dvStep)));
                        const col = `rgba(${sp.rgb[0]},${sp.rgb[1]},${sp.rgb[2]},${(alpha * 0.94).toFixed(3)})`;
                        const cxD = rp.x + dir * 5 + sway * 0.35;
                        const cyD = rp.y + len * 0.62;
                        const exD = tipX + (k - 2.5) * 1.4;
                        const eyD = tipY + (k % 2) * 3;
                        drawPixelCurve(ctx, rp.x, rp.y, cxD, cyD, exD, eyD, 0.85, sp.w, col);
                        if (k === 2 || k === 3) {
                            const bp = quadPt(rp.x, rp.y, cxD, cyD, exD, eyD, 0.55);
                            drawPixelBlob(ctx, bp.x, bp.y, 2, col, null);
                        }
                    });
                }
            }
        }
    }

    function syncDriftCards(frames) {
        const activeSet = new Set(frames);
        for (const key of state.drifts.keys()) {
            if (!activeSet.has(key)) {
                state.drifts.delete(key);
            }
        }
        frames.forEach((frame) => {
            const r = frame.getBoundingClientRect();
            const binsCount = Math.max(14, Math.ceil(Math.max(r.width, 80) / 4));
            const existing = state.drifts.get(frame);
            if (!existing || Math.abs(existing.bins.length - binsCount) > 4) {
                const bins = new Float32Array(binsCount);
                const targets = new Float32Array(binsCount);
                for (let i = 0; i < binsCount; i++) {
                    const edge = Math.min((i + 0.5) / 4, (binsCount - 0.5 - i) / 4, 1);
                    const base = (5.2 + Math.sin(i * 0.28) * 1.8 + Math.cos(i * 0.62) * 0.9) * edge;
                    bins[i] = base;
                    targets[i] = base;
                }
                state.drifts.set(frame, { bins, targets, binW: 4 });
            }
        });
    }

    function initSnowflakes() {
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const count = vw < 640 ? 48 : 96;
        const palette = ['#7FB4E6', '#98C4EE', '#B4D4F4', '#6DA6DF', '#FFFFFF'];
        state.flakes = [];
        for (let i = 0; i < count; i++) {
            const big = Math.random() < 0.38;
            state.flakes.push({
                x: Math.random() * vw,
                y: Math.random() * vh,
                vy: 24 + Math.random() * 28,
                vx: (Math.random() - 0.5) * 12,
                size: big ? 4 : 3,
                phase: Math.random() * Math.PI * 2,
                color: palette[i % palette.length]
            });
        }
    }

    function addSnowToDrift(drift, binIdx, amount) {
        const len = drift.targets.length;
        const kernel = [0.25, 0.62, 1.0, 0.62, 0.25];
        for (let k = -2; k <= 2; k++) {
            const idx = binIdx + k;
            if (idx < 0 || idx >= len) continue;
            const edgeFactor = Math.min((idx + 0.5) / 3.5, (len - 0.5 - idx) / 3.5, 1);
            const cap = 20 * edgeFactor;
            drift.targets[idx] = Math.min(cap, drift.targets[idx] + amount * kernel[k + 2]);
        }
    }

    function spawnSnowPuff(x, y, vx, vy, count, spread) {
        if (state.puffs.length > 340) return;
        const sp = spread === undefined ? 44 : spread;
        for (let i = 0; i < count; i++) {
            state.puffs.push({
                x: x + (Math.random() - 0.5) * 5,
                y: y + (Math.random() - 0.5) * 4,
                vx: vx + (Math.random() - 0.5) * sp,
                vy: vy + Math.random() * 20,
                size: Math.random() < 0.5 ? 3 : 4,
                life: 0.72 + Math.random() * 0.55,
                tint: Math.random() < 0.5 ? '#FFFFFF' : '#9CC7EF'
            });
        }
    }

    function shakeOffAllSnow() {
        for (const [frame, drift] of state.drifts.entries()) {
            const r = frame.getBoundingClientRect();
            if (r.bottom < 0 || r.top > window.innerHeight || r.width <= 0) continue;
            const len = drift.bins.length;
            const stepW = r.width / len;
            for (let i = 0; i < len; i++) {
                if (drift.bins[i] > 1.2) {
                    if (i % 2 === 0) {
                        spawnSnowPuff(r.left + i * stepW, r.top - drift.bins[i] * 0.5, (Math.random() - 0.5) * 110, -35, 2, 46);
                    }
                    drift.bins[i] *= 0.16;
                    drift.targets[i] *= 0.16;
                }
            }
        }
    }

    function renderNewYearFrame(dt, now) {
        const bCtx = state.backCtx;
        const fCtx = state.frontCtx;
        if (!bCtx || !fCtx) return;
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const lbOpen = document.body.classList.contains('lb-open') || document.body.classList.contains('mobile-lightbox-open');

        bCtx.setTransform(DPR, 0, 0, DPR, 0, 0);
        bCtx.imageSmoothingEnabled = false;
        bCtx.clearRect(0, 0, vw, vh);

        fCtx.setTransform(DPR, 0, 0, DPR, 0, 0);
        fCtx.imageSmoothingEnabled = false;
        fCtx.clearRect(0, 0, vw, vh);

        const visibleCards = [];
        if (!lbOpen) {
            for (const [frame, drift] of state.drifts.entries()) {
                if (!document.body.contains(frame)) continue;
                const proj = createCardProjector(frame, now);
                const r = proj.rect;
                if (r.width <= 0 || r.height <= 0 || r.bottom < -30 || r.top > vh + 30) continue;
                const tl = proj.project(0, 0);
                const tr = proj.project(1, 0);
                visibleCards.push({ frame, drift, r, tl, tr });
            }
        }

        for (let i = 0; i < state.flakes.length; i++) {
            const fl = state.flakes[i];
            fl.phase += dt * 1.2;
            const prevY = fl.y;
            fl.y += fl.vy * dt;
            fl.x += (fl.vx + Math.sin(fl.phase) * 9) * dt;
            if (fl.x < -8) fl.x = vw + 4;
            if (fl.x > vw + 8) fl.x = -4;

            let landed = false;
            if (!lbOpen) {
                for (let c = 0; c < visibleCards.length; c++) {
                    const vc = visibleCards[c];
                    const minX = Math.min(vc.tl.x, vc.tr.x);
                    const maxX = Math.max(vc.tl.x, vc.tr.x);
                    if (fl.x >= minX && fl.x <= maxX) {
                        const u = (fl.x - vc.tl.x) / Math.max(1, vc.tr.x - vc.tl.x);
                        const edgeY = vc.tl.y + (vc.tr.y - vc.tl.y) * u;
                        if (prevY <= edgeY + 4 && fl.y >= edgeY - 2) {
                            const binIdx = Math.max(0, Math.min(vc.drift.targets.length - 1, Math.floor(u * vc.drift.targets.length)));
                            addSnowToDrift(vc.drift, binIdx, 3.6);
                            landed = true;
                            break;
                        }
                    }
                }
            }

            if (landed || fl.y > vh + 8) {
                fl.y = -6 - Math.random() * 20;
                fl.x = Math.random() * vw;
            }

            const rx = Math.round(fl.x / 2) * 2;
            const ry = Math.round(fl.y / 2) * 2;
            bCtx.fillStyle = fl.color;
            bCtx.fillRect(rx, ry, fl.size, fl.size);
            if (fl.size >= 4) {
                bCtx.fillStyle = '#FFFFFF';
                bCtx.fillRect(rx + 1, ry + 1, 2, 2);
            }
        }

        if (lbOpen) return;

        const brushRadius = 24;

        for (let c = 0; c < visibleCards.length; c++) {
            const { frame, drift, tl, tr } = visibleCards[c];
            const bins = drift.bins;
            const targets = drift.targets;
            const len = bins.length;
            const edgeDx = tr.x - tl.x;
            const edgeDy = tr.y - tl.y;
            const edgeLen = Math.max(1, Math.hypot(edgeDx, edgeDy));
            const stepW = edgeLen / len;
            const angle = Math.atan2(edgeDy, edgeDx);

            if (Math.random() < dt * 3.4) {
                const randIdx = Math.floor(Math.random() * len);
                addSnowToDrift(drift, randIdx, 2.2);
            }

            const isTilted = frame.classList.contains('tilt-active');
            if (isTilted) {
                const tiltY = Number(frame._tiltY) || 0;
                const slopeFromEdge = edgeDy / edgeLen;
                const combinedSlope = tiltY * 0.085 + slopeFromEdge * 3.5;
                if (Math.abs(combinedSlope) > 0.14) {
                    const slideDir = combinedSlope > 0 ? 1 : -1;
                    const strength = Math.min(1, Math.abs(combinedSlope));
                    const shiftRate = Math.min(0.88, dt * (9.0 + strength * 16.0));
                    let spilled = 0;

                    if (slideDir > 0) {
                        for (let i = len - 1; i >= 1; i--) {
                            const moved = bins[i - 1] * shiftRate;
                            bins[i - 1] -= moved;
                            targets[i - 1] = Math.min(targets[i - 1], bins[i - 1]);
                            if (i === len - 1) {
                                spilled += moved;
                            } else {
                                bins[i] = Math.min(22, bins[i] + moved);
                                targets[i] = Math.max(targets[i], bins[i]);
                            }
                        }
                        if (bins[len - 1] > 0.25) {
                            const drain = bins[len - 1] * Math.min(0.92, dt * (9 + strength * 14));
                            bins[len - 1] -= drain;
                            targets[len - 1] = Math.min(targets[len - 1], bins[len - 1]);
                            spilled += drain;
                        }
                        if (spilled > 0.12) {
                            spawnSnowPuff(tr.x + 2, tr.y - Math.min(8, bins[len - 1] * 0.4), 34 + strength * 65, 22 + strength * 35, spilled > 0.7 ? 3 : 1, 16);
                        }
                    } else {
                        for (let i = 0; i < len - 1; i++) {
                            const moved = bins[i + 1] * shiftRate;
                            bins[i + 1] -= moved;
                            targets[i + 1] = Math.min(targets[i + 1], bins[i + 1]);
                            if (i === 0) {
                                spilled += moved;
                            } else {
                                bins[i] = Math.min(22, bins[i] + moved);
                                targets[i] = Math.max(targets[i], bins[i]);
                            }
                        }
                        if (bins[0] > 0.25) {
                            const drain = bins[0] * Math.min(0.92, dt * (9 + strength * 14));
                            bins[0] -= drain;
                            targets[0] = Math.min(targets[0], bins[0]);
                            spilled += drain;
                        }
                        if (spilled > 0.12) {
                            spawnSnowPuff(tl.x - 2, tl.y - Math.min(8, bins[0] * 0.4), -(34 + strength * 65), 22 + strength * 35, spilled > 0.7 ? 3 : 1, 16);
                        }
                    }
                }
            }

            if (state.pointerActive) {
                const minX = Math.min(tl.x, tr.x) - brushRadius;
                const maxX = Math.max(tl.x, tr.x) + brushRadius;
                const minY = Math.min(tl.y, tr.y) - 28;
                const maxY = Math.max(tl.y, tr.y) + 22;
                if (state.pointerX >= minX && state.pointerX <= maxX && state.pointerY >= minY && state.pointerY <= maxY) {
                    for (let i = 0; i < len; i++) {
                        const u = (i + 0.5) / len;
                        const bx = tl.x + edgeDx * u;
                        const by = tl.y + edgeDy * u - bins[i] * 0.4;
                        const d = Math.hypot(bx - state.pointerX, by - state.pointerY);
                        if (d < brushRadius && bins[i] > 0.4) {
                            const factor = 1 - d / brushRadius;
                            const removed = bins[i] * Math.min(1, factor * 0.94);
                            bins[i] = Math.max(0, bins[i] - removed);
                            targets[i] = Math.max(0, targets[i] - removed);
                            if (removed > 0.7 && Math.random() < 0.6) {
                                spawnSnowPuff(bx, by, state.pointerVx * 0.65, -26 + state.pointerVy * 0.25, 2, 30);
                            }
                        }
                    }
                }
            }

            const lerp = Math.min(1, dt * 8.0);
            fCtx.save();
            fCtx.translate(tl.x, tl.y);
            fCtx.rotate(angle);
            for (let i = 0; i < len; i++) {
                bins[i] += (targets[i] - bins[i]) * lerp;
                const h = Math.round(bins[i] / 2) * 2;
                if (h < 2) continue;
                const x = Math.round((i * stepW) / 2) * 2;
                const w = Math.max(2, Math.ceil(stepW / 2) * 2);
                const topY = -h + 2;
                fCtx.fillStyle = '#84B9E8';
                fCtx.fillRect(x, topY - 2, w, 2);
                fCtx.fillStyle = '#FFFFFF';
                fCtx.fillRect(x, topY, w, h);
                fCtx.fillStyle = '#B8D8F5';
                fCtx.fillRect(x, 0, w, 2);
            }
            fCtx.restore();
        }

        for (let i = state.puffs.length - 1; i >= 0; i--) {
            const p = state.puffs[i];
            p.life -= dt;
            if (p.life <= 0) {
                state.puffs.splice(i, 1);
                continue;
            }
            p.vy += 260 * dt;
            p.x += p.vx * dt;
            p.y += p.vy * dt;
            const alpha = Math.min(1, p.life / 0.45);
            fCtx.globalAlpha = alpha;
            fCtx.fillStyle = p.tint;
            fCtx.fillRect(Math.round(p.x / 2) * 2, Math.round(p.y / 2) * 2, p.size, p.size);
        }
        fCtx.globalAlpha = 1;
    }

    function updateAngelEyes(force) {
        if (!force && !state.eyesDirty) return;
        state.eyesDirty = false;
        const vw = Math.max(1, window.innerWidth);
        const vh = Math.max(1, window.innerHeight);

        const chromeGap = Math.max(64, Math.min(140, ((window.outerHeight || vh + 88) - vh) * 0.72));
        const favOriginX = vw * 0.5;
        const favOriginY = -chromeGap;
        const fvx = state.pointerX - favOriginX;
        const fvy = state.pointerY - favOriginY;
        const fDist = Math.hypot(fvx, fvy) || 1;
        const fux = fvx / fDist;
        const fuy = fvy / fDist;
        const fdx = Math.max(-3, Math.min(3, Math.round(fux * 3.4)));
        const fdy = state.pointerY < 26
            ? 0
            : Math.max(0, Math.min(3, Math.round(fuy * 3.2)));
        applyFavicon(fdx, fdy);

        const irises = state.cachedIrises;
        for (let i = 0; i < irises.length; i++) {
            const iris = irises[i];
            const aperture = iris.parentElement;
            if (!aperture) continue;
            const rect = aperture.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0 || rect.bottom < -40 || rect.top > vh + 40) continue;
            const cxFrac = Number(iris.dataset.cxFrac) || 0.5;
            const cyFrac = Number(iris.dataset.cyFrac) || 0.5;
            const cx = rect.left + rect.width * cxFrac;
            const cy = rect.top + rect.height * cyFrac;
            const dx = state.pointerX - cx;
            const dy = state.pointerY - cy;
            const dist = Math.hypot(dx, dy);
            if (dist < 0.5) {
                iris.style.transform = 'translate3d(0px, 0px, 0)';
                continue;
            }
            const ux = dx / dist;
            const uy = dy / dist;
            const maxX = Number(iris.dataset.maxX) || 8;
            const maxY = Number(iris.dataset.maxY) || 4.5;
            const ellR = 1 / Math.hypot(ux / maxX, uy / maxY);
            const strength = Math.min(1, dist / 115);
            const ox = ux * ellR * strength;
            const oy = uy * ellR * strength;
            iris.style.transform = `translate3d(${ox.toFixed(2)}px, ${oy.toFixed(2)}px, 0)`;
        }
    }

    function updateAngelAudioButtons() {
        const label = state.angelAudioOn ? 'аудиоканал 04 · вкл' : 'аудиоканал 04 · выкл';
        document.querySelectorAll('#angel-audio-btn, #angel-home-audio-btn').forEach((btn) => {
            btn.textContent = label;
            btn.classList.toggle('is-on', state.angelAudioOn);
            btn.setAttribute('aria-pressed', state.angelAudioOn ? 'true' : 'false');
        });
    }

    function startAngelAudio() {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return false;
        if (!state.angelAudioCtx) {
            const ctx = new AudioCtx();
            const master = ctx.createGain();
            master.gain.value = 0.0001;
            master.connect(ctx.destination);

            const freqs = [110, 164.81, 220, 277.18, 329.63, 466.16, 659.25];
            freqs.forEach((f, idx) => {
                const osc = ctx.createOscillator();
                osc.type = idx % 2 === 0 ? 'sine' : 'triangle';
                osc.frequency.value = f;
                const g = ctx.createGain();
                g.gain.value = idx < 2 ? 0.09 : 0.035;
                const lfo = ctx.createOscillator();
                const lfoG = ctx.createGain();
                lfo.frequency.value = 0.12 + idx * 0.07;
                lfoG.gain.value = idx % 2 === 0 ? 1.8 : 3.2;
                lfo.connect(lfoG);
                lfoG.connect(osc.frequency);
                osc.connect(g);
                g.connect(master);
                osc.start();
                lfo.start();
            });

            state.angelAudioCtx = ctx;
            state.angelAudioGain = master;
        }

        const ctx = state.angelAudioCtx;
        const doEnable = () => {
            if (ctx.state !== 'running') return;
            state.angelAudioOn = true;
            const now = ctx.currentTime;
            state.angelAudioGain.gain.cancelScheduledValues(now);
            state.angelAudioGain.gain.setValueAtTime(Math.max(0.0001, state.angelAudioGain.gain.value), now);
            state.angelAudioGain.gain.exponentialRampToValueAtTime(0.22, now + 1.2);
            updateAngelAudioButtons();
        };

        if (ctx.state === 'suspended') {
            ctx.resume().then(doEnable).catch(() => {});
        } else {
            doEnable();
        }
        return true;
    }

    function stopAngelAudio() {
        state.angelAudioOn = false;
        if (state.angelAudioCtx && state.angelAudioGain) {
            const now = state.angelAudioCtx.currentTime;
            state.angelAudioGain.gain.cancelScheduledValues(now);
            state.angelAudioGain.gain.setValueAtTime(Math.max(0.0001, state.angelAudioGain.gain.value), now);
            state.angelAudioGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.35);
        }
        updateAngelAudioButtons();
    }

    function toggleAngelAudio() {
        if (state.angelAudioOn) stopAngelAudio();
        else startAngelAudio();
    }

    function injectAngelSessionAudioButton() {
        const actions = document.querySelector('.session-actions');
        const driveBtn = document.getElementById('drive-open-btn');
        if (!actions || !driveBtn) return;
        actions.classList.add('has-angel-audio');
        if (document.getElementById('angel-audio-btn')) return;
        const btn = document.createElement('button');
        btn.id = 'angel-audio-btn';
        btn.type = 'button';
        btn.className = 'btn btn-secondary theme-angel-audio-btn';
        btn.textContent = 'аудиоканал 04 · выкл';
        btn.setAttribute('aria-pressed', 'false');
        btn.addEventListener('click', toggleAngelAudio);
        actions.insertBefore(btn, driveBtn);
    }

    function injectAngelHomeAudioButton() {
        if (document.getElementById('angel-home-audio-btn')) return;
        const btn = document.createElement('button');
        btn.id = 'angel-home-audio-btn';
        btn.type = 'button';
        btn.className = 'theme-angel-home-audio';
        btn.textContent = 'аудиоканал 04 · выкл';
        btn.setAttribute('aria-pressed', 'false');
        btn.addEventListener('click', toggleAngelAudio);
        document.body.appendChild(btn);
    }

    function startAngelSubtleGlitch() {
        if (prefersReducedMotion()) return;
        const tick = () => {
            state.angelGlitchTimer = window.setTimeout(() => {
                if (!document.hidden) {
                    const target = document.getElementById('nav-count') || document.querySelector('.theme-angel-path');
                    if (target) {
                        target.style.transform = `translate3d(${Math.random() < 0.5 ? 1 : -1}px, 0, 0)`;
                        window.setTimeout(() => {
                            target.style.transform = '';
                        }, 55);
                    }
                }
                tick();
            }, 4200 + Math.random() * 5800);
        };
        tick();
    }

    function startLoop() {
        if (state.rafId || prefersReducedMotion()) return;
        state.lastFrameTs = performance.now();
        const step = (now) => {
            state.rafId = requestAnimationFrame(step);
            if (document.hidden) {
                state.lastFrameTs = now;
                return;
            }
            const dt = Math.min(0.05, Math.max(0.001, (now - state.lastFrameTs) / 1000));
            state.lastFrameTs = now;

            if (theme === 'halloween') {
                renderStrandsFrame(now);
            } else if (theme === 'angel') {
                renderStrandsFrame(now);
                updateAngelEyes(false);
            } else if (theme === 'new_year') {
                renderNewYearFrame(dt, now);
            }
        };
        state.rafId = requestAnimationFrame(step);
    }

    function bindInputListeners() {
        window.addEventListener('mousemove', (e) => {
            state.pointerVx = e.clientX - state.pointerX;
            state.pointerVy = e.clientY - state.pointerY;
            state.pointerX = e.clientX;
            state.pointerY = e.clientY;
            state.pointerActive = true;
            state.eyesDirty = true;
        }, { passive: true });

        window.addEventListener('scroll', () => {
            if (theme === 'angel') state.eyesDirty = true;
        }, { passive: true });

        window.addEventListener('mouseleave', () => {
            state.pointerActive = false;
        }, { passive: true });

        window.addEventListener('touchstart', (e) => {
            if (!e.touches || !e.touches[0]) return;
            state.pointerX = e.touches[0].clientX;
            state.pointerY = e.touches[0].clientY;
            state.pointerVx = 0;
            state.pointerVy = 0;
            state.pointerActive = true;
            state.eyesDirty = true;
            if (theme === 'angel') updateAngelEyes(true);
        }, { passive: true });

        window.addEventListener('touchmove', (e) => {
            if (!e.touches || !e.touches[0]) return;
            const tx = e.touches[0].clientX;
            const ty = e.touches[0].clientY;
            state.pointerVx = tx - state.pointerX;
            state.pointerVy = ty - state.pointerY;
            state.pointerX = tx;
            state.pointerY = ty;
            state.pointerActive = true;
            state.eyesDirty = true;
            if (theme === 'angel') updateAngelEyes(true);
        }, { passive: true });

        window.addEventListener('touchend', () => {
            state.pointerActive = false;
        }, { passive: true });

        if (theme === 'new_year' && typeof window.DeviceMotionEvent !== 'undefined') {
            let lastAx = 0;
            let lastAy = 0;
            let lastAz = 0;
            let hasAccel = false;
            let lastShakeTs = 0;
            window.addEventListener('devicemotion', (e) => {
                const acc = e.accelerationIncludingGravity || e.acceleration;
                if (!acc) return;
                const ax = acc.x || 0;
                const ay = acc.y || 0;
                const az = acc.z || 0;
                if (hasAccel) {
                    const delta = Math.abs(ax - lastAx) + Math.abs(ay - lastAy) + Math.abs(az - lastAz);
                    const now = performance.now();
                    if (delta > 21 && now - lastShakeTs > 750) {
                        lastShakeTs = now;
                        shakeOffAllSnow();
                    }
                }
                lastAx = ax;
                lastAy = ay;
                lastAz = az;
                hasAccel = true;
            }, { passive: true });
        }

        let resizeTimer = null;
        window.addEventListener('resize', () => {
            resizeFxCanvases();
            if (resizeTimer) window.clearTimeout(resizeTimer);
            resizeTimer = window.setTimeout(() => {
                resizeTimer = null;
                refresh();
            }, 140);
        }, { passive: true });
    }

    function refresh() {
        injectBrandUI();
        decorateCards();
        if (theme === 'angel') {
            state.cachedIrises = Array.from(document.querySelectorAll('[data-eye-iris="1"]'));
            state.eyesDirty = true;
            updateAngelEyes(true);
        }
    }

    function init() {
        applyFavicon(0, 0);
        ensureFxCanvases();
        if (theme === 'new_year') {
            initSnowflakes();
        }
        bindInputListeners();
        refresh();
        requestAnimationFrame(refresh);

        if (theme === 'halloween' || theme === 'angel' || theme === 'new_year') {
            startLoop();
        }

        if (theme === 'angel') {
            startAngelSubtleGlitch();
            try {
                startAngelAudio();
            } catch (_) {}
        }
    }

    window.__ratnejalThemes = {
        theme,
        refresh,
        appendThemeToHref,
        onTiltChange
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
