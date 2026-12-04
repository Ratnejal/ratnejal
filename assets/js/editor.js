(function () {
    'use strict';

    let editorInitialized = false;
    let draggedElement = null;
    const deletedHistory = [];

    function injectEditorStyles() {
        if (document.getElementById('ratnejal-editor-styles')) return;
        const style = document.createElement('style');
        style.id = 'ratnejal-editor-styles';
        style.textContent = `
            .delete-photo-btn { display: none; }
            .edit-mode-active .delete-photo-btn { display: block; }
            .size-toggle-btn { display: none; }
            .edit-mode-active .size-toggle-btn { display: block; }
            body.edit-mode-active #tg-floating-btn { bottom: 220px; }
            .edit-mode-active .sortable-photo-item {
                cursor: grab;
                outline: 2px dashed #111111;
                outline-offset: 4px;
            }
            .edit-mode-active .sortable-photo-item:active { cursor: grabbing; }
            .sortable-photo-item.dragging {
                opacity: 0.35;
                transform: scale(0.97);
            }
            .edit-mode-active [data-editable-text] {
                outline: 1px dashed rgba(17, 17, 17, 0.45);
                outline-offset: 6px;
                background-color: rgba(255, 250, 205, 0.35);
                cursor: text;
            }
        `;
        document.head.appendChild(style);
    }

    function injectAdminBar() {
        if (document.getElementById('admin-layout-bar')) return;
        const cfg = window.__ratnejalApp.getSiteConfig();
        const crop = (cfg && cfg.meCrop) || {};
        const valX = crop.x ? parseFloat(crop.x) : -38;
        const valY = crop.y ? parseFloat(crop.y) : 8;
        const valScale = crop.scale ? Math.round(parseFloat(crop.scale) * 100) : 113;

        const bar = document.createElement('div');
        bar.id = 'admin-layout-bar';
        bar.className = 'hidden fixed bottom-4 right-4 left-4 sm:left-auto z-50 bg-[#111] text-white font-dot text-xs px-4 py-3.5 shadow-2xl flex flex-col gap-3 border border-white/20 max-w-md';
        bar.innerHTML = `
            <div class="flex items-center justify-between gap-4 border-b border-white/15 pb-2">
                <span>конструктор (Shift+Option+E — скрыть)</span>
                <button id="export-config-btn" type="button" class="bg-white text-black px-3 py-1 hover:bg-neutral-200 transition-colors shrink-0">
                    скопировать конфиг (JSON)
                </button>
            </div>
            <div class="flex flex-wrap gap-2">
                <button id="btn-randomize-gallery" type="button" class="border border-white/40 px-3 py-1 hover:bg-white hover:text-black transition-colors">перемешать страницу</button>
                <button id="btn-undo-delete" type="button" class="border border-white/40 px-3 py-1 hover:bg-white hover:text-black transition-colors">вернуть фото</button>
                <button id="btn-reset-edits" type="button" class="border border-white/40 px-3 py-1 hover:bg-white hover:text-black transition-colors">сбросить правки</button>
            </div>
            <div class="text-[11px] text-neutral-300 leading-normal">
                • перетаскивай фото мышкой (порядок един для ПК и телефона)<br>
                • кликай прямо по любому тексту на сайте, чтобы переписать его
            </div>
            <div class="grid grid-cols-3 gap-2 pt-1 border-t border-white/15 text-[11px]">
                <label class="flex flex-col gap-1">
                    <span>портрет X</span>
                    <input id="ctrl-me-x" type="range" min="-95" max="15" value="${valX}" class="accent-white">
                </label>
                <label class="flex flex-col gap-1">
                    <span>портрет Y</span>
                    <input id="ctrl-me-y" type="range" min="-55" max="25" value="${valY}" class="accent-white">
                </label>
                <label class="flex flex-col gap-1">
                    <span>масштаб</span>
                    <input id="ctrl-me-scale" type="range" min="70" max="155" value="${valScale}" class="accent-white">
                </label>
            </div>
        `;
        document.body.appendChild(bar);

        document.getElementById('export-config-btn').addEventListener('click', exportPhotoOrder);
        document.getElementById('btn-randomize-gallery').addEventListener('click', randomizeCurrentGallery);
        document.getElementById('btn-undo-delete').addEventListener('click', undoDeletePhoto);
        document.getElementById('btn-reset-edits').addEventListener('click', resetSiteEdits);
        ['ctrl-me-x', 'ctrl-me-y', 'ctrl-me-scale'].forEach(id => {
            document.getElementById(id).addEventListener('input', updateMeCropFromSliders);
        });
    }

    function ensureCardControls() {
        const app = window.__ratnejalApp;
        document.querySelectorAll('.sortable-photo-item').forEach(card => {
            if (card.querySelector('.delete-photo-btn')) return;
            const span = card.dataset.colSpan || '6';

            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'delete-photo-btn absolute top-2 left-2 sm:top-3 sm:left-3 z-30 bg-black/90 hover:bg-red-600 text-white font-dot text-[10px] sm:text-xs px-2 py-0.5 sm:px-2.5 sm:py-1 transition-colors';
            delBtn.textContent = '✕';
            delBtn.setAttribute('aria-label', 'Удалить фото из сетки');
            delBtn.addEventListener('click', e => deletePhotoItem(e, delBtn));

            const sizeBtn = document.createElement('button');
            sizeBtn.type = 'button';
            sizeBtn.className = 'size-toggle-btn absolute top-2 right-2 sm:top-3 sm:right-3 z-30 bg-black text-white font-dot text-[10px] sm:text-xs px-2 py-0.5 sm:px-2.5 sm:py-1';
            sizeBtn.textContent = `размер: ${app.SPAN_LABELS[span] || span}`;
            sizeBtn.addEventListener('click', e => cycleItemSpan(e, sizeBtn));

            card.appendChild(delBtn);
            card.appendChild(sizeBtn);
        });
    }

    function buildConfigPayload() {
        const galleries = id => [...document.querySelectorAll(`#${id} .sortable-photo-item`)].map(el => ({
            id: el.dataset.photoId,
            colSpan: el.dataset.colSpan || '6'
        }));
        const texts = {};
        document.querySelectorAll('[data-editable-text]').forEach(el => {
            texts[el.dataset.editableText] = el.innerHTML.trim();
        });
        const xEl = document.getElementById('ctrl-me-x');
        const yEl = document.getElementById('ctrl-me-y');
        const sEl = document.getElementById('ctrl-me-scale');
        const meCrop = {
            x: (xEl ? xEl.value : -38) + '%',
            y: (yEl ? yEl.value : 8) + '%',
            scale: ((sEl ? Number(sEl.value) : 113) / 100).toFixed(2)
        };
        return {
            meCrop,
            texts,
            portraits: galleries('portraits-sortable-grid'),
            reportage: galleries('reportage-sortable-grid')
        };
    }

    function saveSiteConfig() {
        try {
            localStorage.setItem(window.__ratnejalApp.SITE_CONFIG_KEY, JSON.stringify(buildConfigPayload()));
        } catch (_) {}
    }

    function deletePhotoItem(e, button) {
        e.preventDefault();
        e.stopPropagation();
        const card = button.closest('.sortable-photo-item');
        if (!card) return;
        const gridId = card.parentElement.id;
        deletedHistory.push({
            gridId,
            card,
            index: [...card.parentElement.children].indexOf(card)
        });
        card.remove();
        window.__ratnejalApp.applyEditorialRowPolish(gridId);
        saveSiteConfig();
        requestAnimationFrame(() => window.remeasureTiltRects && window.remeasureTiltRects());
    }

    function undoDeletePhoto() {
        const record = deletedHistory.pop();
        if (!record) return;
        const grid = document.getElementById(record.gridId);
        if (!grid) return;
        grid.insertBefore(record.card, grid.children[record.index] || null);
        window.__ratnejalApp.applyEditorialRowPolish(record.gridId);
        saveSiteConfig();
        requestAnimationFrame(() => window.remeasureTiltRects && window.remeasureTiltRects());
    }

    function randomizeCurrentGallery() {
        const app = window.__ratnejalApp;
        const page = app.getCurrentPage();
        const id = page === 'portraits' ? 'portraits-sortable-grid' : page === 'reportage' ? 'reportage-sortable-grid' : null;
        if (!id) return;
        const grid = document.getElementById(id);
        if (!grid) return;
        const items = [...grid.children];
        for (let i = items.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [items[i], items[j]] = [items[j], items[i]];
        }
        const ids = items.map(el => el.dataset.photoId);
        const newPlan = app.computeEditorialSpans(ids);
        items.forEach((card, idx) => {
            const plan = newPlan[idx] || { span: '6', offset: false };
            app.setItemSpan(card, plan.span);
            card.dataset.editorialOffset = plan.offset ? '1' : '0';
            grid.appendChild(card);
        });
        app.applyEditorialRowPolish(id);
        saveSiteConfig();
        requestAnimationFrame(() => window.remeasureTiltRects && window.remeasureTiltRects());
    }

    function resetSiteEdits() {
        const key = window.__ratnejalApp.SITE_CONFIG_KEY;
        localStorage.removeItem(key);
        for (let v = 1; v <= 11; v++) {
            localStorage.removeItem(`ratnejal-site-config-v${v}`);
        }
        window.location.reload();
    }

    function updateMeCropFromSliders() {
        const x = document.getElementById('ctrl-me-x').value;
        const y = document.getElementById('ctrl-me-y').value;
        const scale = (document.getElementById('ctrl-me-scale').value / 100).toFixed(2);
        document.documentElement.style.setProperty('--me-x', `${x}%`);
        document.documentElement.style.setProperty('--me-y', `${y}%`);
        document.documentElement.style.setProperty('--me-scale', scale);
        saveSiteConfig();
    }

    function cycleItemSpan(e, btn) {
        e.stopPropagation();
        const app = window.__ratnejalApp;
        const card = btn.closest('.sortable-photo-item');
        if (!card) return;
        const spans = ['5', '6', '7', '12', '4', '8'];
        const current = card.dataset.colSpan || '6';
        const next = spans[(spans.indexOf(current) + 1) % spans.length];
        app.setItemSpan(card, next);
        if (card.parentElement && card.parentElement.id) {
            app.applyEditorialRowPolish(card.parentElement.id);
        }
        saveSiteConfig();
        if (window.remeasureTiltRects) setTimeout(window.remeasureTiltRects, 200);
    }

    function exportPhotoOrder() {
        const json = JSON.stringify(buildConfigPayload(), null, 2);
        const btn = document.getElementById('export-config-btn');
        const showCopied = () => {
            if (!btn) return;
            const oldText = btn.textContent;
            btn.textContent = 'скопировано в буфер!';
            setTimeout(() => { btn.textContent = oldText; }, 2000);
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(json).then(showCopied).catch(() => {
                fallbackCopy(json);
                showCopied();
            });
        } else {
            fallbackCopy(json);
            showCopied();
        }
    }

    function fallbackCopy(text) {
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.style.cssText = 'position:fixed;left:-9999px;top:-9999px;';
        document.body.appendChild(textarea);
        textarea.select();
        try { document.execCommand('copy'); } catch (_) {}
        document.body.removeChild(textarea);
    }

    function initSortableGalleries() {
        const app = window.__ratnejalApp;
        ['portraits-sortable-grid', 'reportage-sortable-grid'].forEach(gridId => {
            const container = document.getElementById(gridId);
            if (!container) return;

            container.addEventListener('dragstart', e => {
                if (!app.isEditMode()) return;
                const target = e.target.closest('.sortable-photo-item');
                if (!target) return;
                draggedElement = target;
                requestAnimationFrame(() => target.classList.add('dragging'));
            });

            container.addEventListener('dragend', () => {
                if (draggedElement) {
                    draggedElement.classList.remove('dragging');
                    draggedElement = null;
                }
                app.applyEditorialRowPolish(container.id);
                saveSiteConfig();
                requestAnimationFrame(() => window.remeasureTiltRects && window.remeasureTiltRects());
            });

            container.addEventListener('dragover', e => {
                if (!app.isEditMode() || !draggedElement) return;
                e.preventDefault();
                const overItem = e.target.closest('.sortable-photo-item');
                if (overItem && overItem !== draggedElement && overItem.parentNode === container) {
                    const rect = overItem.getBoundingClientRect();
                    const insertAfter = (e.clientY - rect.top) > (rect.height / 2);
                    container.insertBefore(draggedElement, insertAfter ? overItem.nextSibling : overItem);
                }
            });
        });
    }

    function initTouchSort() {
        const app = window.__ratnejalApp;
        let touchItem = null, startX = 0, startY = 0, moved = false;

        document.addEventListener('pointerdown', e => {
            if (!app.isEditMode() || e.pointerType === 'mouse') return;
            const item = e.target.closest('.sortable-photo-item');
            if (!item || e.target.closest('.size-toggle-btn') || e.target.closest('.delete-photo-btn')) return;
            touchItem = item;
            startX = e.clientX;
            startY = e.clientY;
            moved = false;
        }, { passive: true });

        document.addEventListener('pointermove', e => {
            if (!app.isEditMode() || !touchItem || e.pointerType === 'mouse') return;
            if (!moved) {
                if (Math.hypot(e.clientX - startX, e.clientY - startY) < 10) return;
                moved = true;
                touchItem.classList.add('dragging');
                touchItem.style.touchAction = 'none';
            }
            e.preventDefault();
            const under = document.elementFromPoint(e.clientX, e.clientY);
            const overItem = under && under.closest('.sortable-photo-item');
            if (overItem && overItem !== touchItem && overItem.parentNode === touchItem.parentNode) {
                const rect = overItem.getBoundingClientRect();
                const insertAfter = (e.clientY - rect.top) > (rect.height / 2);
                touchItem.parentNode.insertBefore(touchItem, insertAfter ? overItem.nextSibling : overItem);
            }
        }, { passive: false });

        const finish = () => {
            if (!touchItem) return;
            const parentGridId = touchItem.parentNode && touchItem.parentNode.id;
            touchItem.classList.remove('dragging');
            touchItem.style.touchAction = '';
            touchItem = null;
            if (parentGridId) app.applyEditorialRowPolish(parentGridId);
            saveSiteConfig();
            requestAnimationFrame(() => window.remeasureTiltRects && window.remeasureTiltRects());
        };

        document.addEventListener('pointerup', finish);
        document.addEventListener('pointercancel', finish);
    }

    function setEditMode(enabled) {
        const app = window.__ratnejalApp;
        app.setEditModeFlag(enabled);
        document.body.classList.toggle('edit-mode-active', enabled);
        const bar = document.getElementById('admin-layout-bar');
        if (bar) bar.classList.toggle('hidden', !enabled);

        if (enabled) {
            document.querySelectorAll('.steam-card').forEach(card => app.resetCardTilt(card));
        } else if (window.remeasureTiltRects) {
            requestAnimationFrame(() => window.remeasureTiltRects());
        }

        document.querySelectorAll('.sortable-photo-item').forEach(item => {
            if (enabled) item.setAttribute('draggable', 'true');
            else item.removeAttribute('draggable');
        });

        document.querySelectorAll('[data-editable-text]').forEach(el => {
            el.contentEditable = enabled ? 'true' : 'false';
        });
    }

    window.__ratnejalEditor = {
        initAndToggle: function (forceState) {
            if (!editorInitialized) {
                editorInitialized = true;
                injectEditorStyles();
                injectAdminBar();
                ensureCardControls();
                initSortableGalleries();
                initTouchSort();
                document.querySelectorAll('[data-editable-text]').forEach(el => el.addEventListener('input', saveSiteConfig));
                window.addEventListener('keydown', e => {
                    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyZ' && window.__ratnejalApp.isEditMode()) {
                        e.preventDefault();
                        undoDeletePhoto();
                    }
                });
            }
            const nextState = typeof forceState === 'boolean' ? forceState : !window.__ratnejalApp.isEditMode();
            setEditMode(nextState);
        }
    };
})();
