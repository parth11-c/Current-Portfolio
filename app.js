const FRAME_DIR =
  'Character_putting_on_glasses_8b685abe_1080p_gwr_video_mvp-ezgif-split%20(1)';
const FRAME_CACHE_VERSION = '2';
const SOURCE_FRAME_COUNT = 234;
const ANCHOR_STRIDE = 8;
const FETCH_CONCURRENCY = 6;
const DECODE_CONCURRENCY = 3;
const SMOOTHING_LAMBDA = 15;
const SETTLE_EPSILON = 0.00025;
const FALLBACK_BG = '#070b0c';

// Build deduplicated frame URLs (source video has 4:1 pulldown duplicates at 13, 18, ..., 233).
const FRAME_URLS = [];
for (let i = 1; i <= SOURCE_FRAME_COUNT; i += 1) {
  if (i >= 13 && (i - 13) % 5 === 0) continue;
  const num = String(i).padStart(3, '0');
  FRAME_URLS.push(`${FRAME_DIR}/ezgif-frame-${num}.jpg?v=${FRAME_CACHE_VERSION}`);
}

const TOTAL_FRAMES = FRAME_URLS.length;
const MAX_CACHED_BITMAPS =
  navigator.deviceMemory && navigator.deviceMemory <= 4 ? 56 : 104;

const PINNED_ANCHORS = new Set();
for (let i = 0; i < TOTAL_FRAMES; i += ANCHOR_STRIDE) {
  PINNED_ANCHORS.add(i);
}
PINNED_ANCHORS.add(TOTAL_FRAMES - 1);

const canvas = document.getElementById('sequence-canvas');
const stage = canvas.parentElement;
const flowRoot = document.getElementById('main-content');
const ctx = canvas.getContext('2d', { alpha: false });
const reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');

let prefersReducedMotion = reducedMotionQuery.matches;
let targetProgress = getScrollProgress();
let displayProgress = targetProgress;
let scrollDirection = 1;
let rafId = null;
let lastFrameTime = 0;
let lastTargetIndex = Math.round(displayProgress * (TOTAL_FRAMES - 1));
let lastDrawnSourceIndex = -1;
let lastDrawnProgress = -1;
let canvasWidth = 0;
let canvasHeight = 0;

const blobs = new Array(TOTAL_FRAMES).fill(null);
const blobPromises = new Map();
const bitmaps = new Map();
const bitmapPromises = new Map();
const decodeQueue = [];
const queuedDecodes = new Set();
let activeDecodes = 0;

function getScrollProgress() {
  const maxScroll = document.documentElement.scrollHeight - window.innerHeight;
  if (maxScroll <= 0) return 0;
  const scrollTop =
    window.scrollY || document.documentElement.scrollTop || document.body.scrollTop || 0;
  return Math.min(1, Math.max(0, scrollTop / maxScroll));
}

function clampFrameIndex(index) {
  return Math.min(TOTAL_FRAMES - 1, Math.max(0, index));
}

function frameDistance(sourceIndex, targetIndex) {
  return sourceIndex === -1 ? Infinity : Math.abs(sourceIndex - targetIndex);
}

function resizeCanvas() {
  const rect = stage.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const nextWidth = Math.max(1, Math.round(rect.width * dpr));
  const nextHeight = Math.max(1, Math.round(rect.height * dpr));

  if (nextWidth === canvasWidth && nextHeight === canvasHeight) return;

  canvasWidth = nextWidth;
  canvasHeight = nextHeight;
  canvas.width = canvasWidth;
  canvas.height = canvasHeight;

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  renderFrame(lastTargetIndex, true);
}

function drawCover(source) {
  if (!canvasWidth || !canvasHeight) return;

  const sw = source.width || 1920;
  const sh = source.height || 1080;
  const isPortrait = canvasWidth < canvasHeight;

  if (!isPortrait) {
    const scale = Math.max(canvasWidth / sw, canvasHeight / sh);
    const dw = sw * scale;
    const dh = sh * scale;

    // Preserve original desktop portrait framing while keeping top hair unclipped.
    const dx = (canvasWidth - dw) * 0.54;
    const dy = (canvasHeight - dh) * 0.14;

    ctx.drawImage(source, dx, dy, dw, dh);
    return;
  }

  // Mobile / portrait framing: reduce scale, center subject dynamically, and feather edges.
  ctx.fillStyle = FALLBACK_BG;
  ctx.fillRect(0, 0, canvasWidth, canvasHeight);

  const targetHeight = Math.min(
    canvasHeight * 0.74,
    Math.max(canvasHeight * 0.62, canvasWidth * 1.38)
  );
  const scale = Math.max(canvasWidth / sw, targetHeight / sh);
  const dw = sw * scale;
  const dh = sh * scale;

  const t = Math.min(1, Math.max(0, displayProgress / 0.9));
  const smoothT = t * t * (3 - 2 * t);
  const focalX = 0.615 - 0.125 * smoothT;
  const dx = Math.min(0, Math.max(canvasWidth - dw, canvasWidth * 0.5 - dw * focalX));
  const dy = Math.round(canvasHeight * 0.08);

  ctx.drawImage(source, dx, dy, dw, dh);

  const topFeatherEnd = dy + dh * 0.07;
  const topGrad = ctx.createLinearGradient(0, dy, 0, topFeatherEnd);
  topGrad.addColorStop(0, '#070b0c');
  topGrad.addColorStop(1, 'rgba(7, 11, 12, 0)');
  ctx.fillStyle = topGrad;
  ctx.fillRect(0, dy - 1, canvasWidth, dh * 0.075);

  const bottomFeatherStart = dy + dh * 0.7;
  const bottomGrad = ctx.createLinearGradient(0, bottomFeatherStart, 0, dy + dh + 2);
  bottomGrad.addColorStop(0, 'rgba(7, 11, 12, 0)');
  bottomGrad.addColorStop(1, '#070b0c');
  ctx.fillStyle = bottomGrad;
  ctx.fillRect(0, bottomFeatherStart, canvasWidth, dh * 0.31);
}

function findClosestDecodedIndex(desiredIndex) {
  if (bitmaps.has(desiredIndex)) return desiredIndex;
  let bestIdx = -1;
  let bestDist = Infinity;

  for (const idx of bitmaps.keys()) {
    const dist = Math.abs(idx - desiredIndex);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = idx;
      if (dist === 1) break;
    }
  }
  return bestIdx;
}

function renderFrame(desiredIndex, force = false) {
  const index = clampFrameIndex(desiredIndex);
  lastTargetIndex = index;

  if (!canvasWidth || !canvasHeight) return;

  const exactBitmap = bitmaps.get(index);
  const portraitPanChanged =
    canvasWidth < canvasHeight && Math.abs(displayProgress - lastDrawnProgress) > 0.0005;

  if (exactBitmap) {
    if (force || lastDrawnSourceIndex !== index || portraitPanChanged) {
      drawCover(exactBitmap);
      lastDrawnSourceIndex = index;
      lastDrawnProgress = displayProgress;
    }
    return;
  }

  enqueueDecode(index, true);

  const fallbackIndex = findClosestDecodedIndex(index);
  if (fallbackIndex === -1) {
    if (lastDrawnSourceIndex === -1) {
      ctx.fillStyle = FALLBACK_BG;
      ctx.fillRect(0, 0, canvasWidth, canvasHeight);
    }
    return;
  }

  const currentDistance = frameDistance(lastDrawnSourceIndex, index);
  const candidateDistance = Math.abs(fallbackIndex - index);

  if (force || candidateDistance < currentDistance || portraitPanChanged) {
    drawCover(bitmaps.get(fallbackIndex));
    lastDrawnSourceIndex = fallbackIndex;
    lastDrawnProgress = displayProgress;
  }
}

function evictDistantBitmapsIfNeeded() {
  while (bitmaps.size > MAX_CACHED_BITMAPS) {
    let victimIdx = -1;
    let maxDist = -1;

    for (const idx of bitmaps.keys()) {
      if (PINNED_ANCHORS.has(idx) || idx === lastTargetIndex || idx === lastDrawnSourceIndex) {
        continue;
      }
      const dist = Math.abs(idx - lastTargetIndex);
      if (dist > maxDist) {
        maxDist = dist;
        victimIdx = idx;
      }
    }

    if (victimIdx === -1) break;
    const victim = bitmaps.get(victimIdx);
    bitmaps.delete(victimIdx);
    if (victim && typeof victim.close === 'function') {
      victim.close();
    }
  }
}

function fetchBlob(index, highPriority = false) {
  if (blobs[index]) return Promise.resolve(blobs[index]);
  if (blobPromises.has(index)) return blobPromises.get(index);

  const promise = fetch(FRAME_URLS[index], {
    priority: highPriority ? 'high' : 'auto',
  })
    .then((response) => {
      if (!response.ok) {
        throw new Error(`Failed to fetch frame ${index}`);
      }
      return response.blob();
    })
    .then((blob) => {
      blobs[index] = blob;
      blobPromises.delete(index);
      return blob;
    })
    .catch((err) => {
      blobPromises.delete(index);
      throw err;
    });

  blobPromises.set(index, promise);
  return promise;
}

function decodeImageFallback(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = (err) => {
      URL.revokeObjectURL(url);
      reject(err);
    };
    img.src = url;
  });
}

function decodeFrame(index, highPriority = false) {
  if (bitmaps.has(index)) return Promise.resolve(bitmaps.get(index));
  if (bitmapPromises.has(index)) return bitmapPromises.get(index);

  const promise = fetchBlob(index, highPriority)
    .then((blob) =>
      typeof createImageBitmap === 'function'
        ? createImageBitmap(blob)
        : decodeImageFallback(blob)
    )
    .then((decoded) => {
      bitmapPromises.delete(index);
      bitmaps.set(index, decoded);
      evictDistantBitmapsIfNeeded();

      if (
        index === lastTargetIndex ||
        Math.abs(index - lastTargetIndex) < frameDistance(lastDrawnSourceIndex, lastTargetIndex)
      ) {
        renderFrame(lastTargetIndex);
      }
      return decoded;
    })
    .catch(() => {
      bitmapPromises.delete(index);
      return null;
    });

  bitmapPromises.set(index, promise);
  return promise;
}

function enqueueDecode(index, urgent = false) {
  const idx = clampFrameIndex(index);
  if (bitmaps.has(idx) || bitmapPromises.has(idx)) return;

  if (queuedDecodes.has(idx)) {
    if (!urgent) return;
    const existingPos = decodeQueue.indexOf(idx);
    if (existingPos > 0) {
      decodeQueue.splice(existingPos, 1);
      decodeQueue.unshift(idx);
    }
    return;
  }

  queuedDecodes.add(idx);
  if (urgent) {
    decodeQueue.unshift(idx);
  } else {
    decodeQueue.push(idx);
  }
  pumpDecodeQueue();
}

function pumpDecodeQueue() {
  while (activeDecodes < DECODE_CONCURRENCY && decodeQueue.length > 0) {
    const idx = decodeQueue.shift();
    queuedDecodes.delete(idx);
    if (bitmaps.has(idx) || bitmapPromises.has(idx)) continue;

    activeDecodes += 1;
    decodeFrame(idx, Math.abs(idx - lastTargetIndex) <= 6).finally(() => {
      activeDecodes -= 1;
      pumpDecodeQueue();
    });
  }
}

function scheduleLookahead(centerIndex) {
  const ahead = scrollDirection >= 0 ? 32 : 16;
  const behind = scrollDirection >= 0 ? 16 : 32;
  const start = clampFrameIndex(centerIndex - behind);
  const end = clampFrameIndex(centerIndex + ahead);

  for (let i = decodeQueue.length - 1; i >= 0; i -= 1) {
    const queuedIdx = decodeQueue[i];
    if (queuedIdx < start || queuedIdx > end) {
      decodeQueue.splice(i, 1);
      queuedDecodes.delete(queuedIdx);
    }
  }

  enqueueDecode(centerIndex, true);
  for (let offset = 1; offset <= Math.max(ahead, behind); offset += 1) {
    const forwardIdx = centerIndex + offset * scrollDirection;
    if (forwardIdx >= start && forwardIdx <= end) {
      enqueueDecode(forwardIdx, offset <= 8);
    }
    const backwardIdx = centerIndex - offset * scrollDirection;
    if (backwardIdx >= start && backwardIdx <= end) {
      enqueueDecode(backwardIdx, false);
    }
  }
}

async function preloadSequence(initialIndex) {
  await decodeFrame(initialIndex, true);
  if (initialIndex !== 0) {
    await decodeFrame(0, true);
  }

  scheduleLookahead(initialIndex);

  const anchors = Array.from(PINNED_ANCHORS).filter((idx) => idx !== initialIndex);
  let cursor = 0;
  async function anchorWorker() {
    while (cursor < anchors.length) {
      const idx = anchors[cursor];
      cursor += 1;
      await decodeFrame(idx, false);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(DECODE_CONCURRENCY, anchors.length) }, anchorWorker)
  );

  const blobOrder = [];
  for (let offset = 0; offset < TOTAL_FRAMES; offset += 1) {
    const right = initialIndex + offset;
    const left = initialIndex - offset;
    if (right < TOTAL_FRAMES) blobOrder.push(right);
    if (offset > 0 && left >= 0) blobOrder.push(left);
  }

  let blobCursor = 0;
  async function blobWorker() {
    while (blobCursor < blobOrder.length) {
      const idx = blobOrder[blobCursor];
      blobCursor += 1;
      if (!blobs[idx]) {
        try {
          await fetchBlob(idx, false);
        } catch {
          // Transient errors retry automatically when scrolled near.
        }
      }
    }
  }
  await Promise.all(Array.from({ length: FETCH_CONCURRENCY }, blobWorker));
}

function tick(now) {
  if (document.hidden) {
    rafId = null;
    return;
  }

  const dt = lastFrameTime ? Math.min(0.05, Math.max(0.001, (now - lastFrameTime) / 1000)) : 1 / 60;
  lastFrameTime = now;

  if (prefersReducedMotion) {
    displayProgress = targetProgress;
  } else {
    const blend = 1 - Math.exp(-SMOOTHING_LAMBDA * dt);
    displayProgress += (targetProgress - displayProgress) * blend;
    if (Math.abs(targetProgress - displayProgress) < SETTLE_EPSILON) {
      displayProgress = targetProgress;
    }
  }

  const frameIndex = clampFrameIndex(Math.round(displayProgress * (TOTAL_FRAMES - 1)));
  renderFrame(frameIndex);

  if (displayProgress !== targetProgress) {
    rafId = requestAnimationFrame(tick);
  } else {
    rafId = null;
    lastFrameTime = 0;
  }
}

function startAnimationLoop() {
  if (rafId !== null || document.hidden) return;
  lastFrameTime = 0;
  rafId = requestAnimationFrame(tick);
}

function handleScroll() {
  const nextTarget = getScrollProgress();
  if (nextTarget !== targetProgress) {
    scrollDirection = nextTarget > targetProgress ? 1 : -1;
    targetProgress = nextTarget;
  }

  const targetFrame = clampFrameIndex(Math.round(targetProgress * (TOTAL_FRAMES - 1)));
  scheduleLookahead(targetFrame);

  if (prefersReducedMotion) {
    displayProgress = targetProgress;
    renderFrame(targetFrame);
    return;
  }

  startAnimationLoop();
}

function handleVisibilityChange() {
  if (document.hidden && rafId !== null) {
    cancelAnimationFrame(rafId);
    rafId = null;
    lastFrameTime = 0;
  } else if (!document.hidden && displayProgress !== targetProgress) {
    startAnimationLoop();
  }
}

reducedMotionQuery.addEventListener('change', (event) => {
  prefersReducedMotion = event.matches;
  if (prefersReducedMotion) {
    displayProgress = targetProgress;
    renderFrame(Math.round(displayProgress * (TOTAL_FRAMES - 1)));
  }
});

const resizeObserver = new ResizeObserver(() => {
  targetProgress = getScrollProgress();
  resizeCanvas();
  if (displayProgress !== targetProgress) {
    startAnimationLoop();
  }
});

resizeObserver.observe(stage);
if (flowRoot) resizeObserver.observe(flowRoot);
window.addEventListener('scroll', handleScroll, { passive: true });
document.addEventListener('visibilitychange', handleVisibilityChange);

resizeCanvas();
preloadSequence(lastTargetIndex);

/* -------------------------------------------------------------------------- */
/* Portfolio UI Interactions                                                  */
/* -------------------------------------------------------------------------- */

// 1. Contact Modal Dialog
const contactDialog = document.getElementById('contact-dialog');
const openContactBtn = document.getElementById('open-contact-btn');
const copyEmailBtn = document.getElementById('copy-email-btn');
const copyStatus = document.getElementById('copy-status');

if (openContactBtn && contactDialog) {
  openContactBtn.addEventListener('click', () => {
    if (!contactDialog.open) {
      contactDialog.showModal();
    }
  });
}

if (copyEmailBtn && copyStatus) {
  copyEmailBtn.addEventListener('click', async () => {
    const email = 'parthbhende11@gmail.com';
    try {
      await navigator.clipboard.writeText(email);
      copyStatus.textContent = 'Email copied';
    } catch {
      copyStatus.textContent = email;
    }
  });
}

// 2. Active Navigation Highlighting
const navLinks = Array.from(document.querySelectorAll('.hud-nav a[data-nav-target]'));
const sections = navLinks
  .map((link) => document.getElementById(link.dataset.navTarget))
  .filter(Boolean);

if (sections.length > 0 && 'IntersectionObserver' in window) {
  const navObserver = new IntersectionObserver(
    (entries) => {
      const visible = entries
        .filter((entry) => entry.isIntersecting)
        .sort((a, b) => b.intersectionRatio - a.intersectionRatio)[0];

      if (!visible) return;
      const activeId = visible.target.id === 'contact' ? 'leadership' : visible.target.id;

      for (const link of navLinks) {
        if (link.dataset.navTarget === activeId) {
          link.setAttribute('aria-current', 'location');
        } else {
          link.removeAttribute('aria-current');
        }
      }
    },
    { rootMargin: '-32% 0px -48% 0px', threshold: [0.05, 0.25, 0.5] }
  );

  for (const section of sections) {
    navObserver.observe(section);
  }
}

// 3. Featured Work Reel Spotlight Card
const SPOTLIGHT_PROJECTS = [
  {
    kicker: '01 / Featured Work',
    title: 'Mines Game',
    sub: 'Spring Boot · MongoDB · Docker',
  },
  {
    kicker: '02 / Featured Work',
    title: 'Travel Location App',
    sub: 'React Native · Maps · Geolocation',
  },
  {
    kicker: '03 / Featured Work',
    title: 'ClgMart Mart',
    sub: 'Supabase · React Native · Live',
  },
  {
    kicker: '04 / Featured Work',
    title: 'Collab Platform',
    sub: 'Supabase · React Native · Live',
  },
];

let spotlightIndex = 0;
const reelKicker = document.getElementById('reel-kicker');
const reelTitle = document.getElementById('reel-title');
const reelSub = document.getElementById('reel-sub');
const reelNextBtn = document.getElementById('reel-next');
const reelJumpLink = document.getElementById('reel-jump');
const projectCards = Array.from(document.querySelectorAll('.project-card'));

function updateSpotlight(index) {
  spotlightIndex = ((index % SPOTLIGHT_PROJECTS.length) + SPOTLIGHT_PROJECTS.length) % SPOTLIGHT_PROJECTS.length;
  const item = SPOTLIGHT_PROJECTS[spotlightIndex];
  if (reelKicker) reelKicker.textContent = item.kicker;
  if (reelTitle) reelTitle.textContent = item.title;
  if (reelSub) reelSub.textContent = item.sub;

  projectCards.forEach((card, cardIdx) => {
    card.classList.toggle('is-spotlight', cardIdx === spotlightIndex);
  });
}

if (reelNextBtn) {
  reelNextBtn.addEventListener('click', () => {
    updateSpotlight(spotlightIndex + 1);
  });
}

if (reelJumpLink) {
  reelJumpLink.addEventListener('click', (event) => {
    const targetCard = projectCards[spotlightIndex];
    if (!targetCard) return;
    event.preventDefault();
    targetCard.scrollIntoView({
      behavior: prefersReducedMotion ? 'auto' : 'smooth',
      block: 'center',
    });
  });
}

updateSpotlight(0);

// 4. Slide-Over Resume Dossier Drawer
const dossierDialog = document.getElementById('dossier-dialog');
const dossierTabs = Array.from(document.querySelectorAll('.dossier-tab[data-tab]'));
const dossierPanels = Array.from(document.querySelectorAll('.dossier-panel[data-panel]'));
const dossierTriggers = Array.from(document.querySelectorAll('.dossier-trigger[data-dossier]'));

function activateDossierTab(tabName, focusItemId = null) {
  for (const tab of dossierTabs) {
    const isActive = tab.dataset.tab === tabName;
    tab.setAttribute('aria-selected', String(isActive));
    tab.tabIndex = isActive ? 0 : -1;
  }
  for (const panel of dossierPanels) {
    panel.hidden = panel.dataset.panel !== tabName;
  }
  for (const block of document.querySelectorAll('.dossier-block.is-highlighted')) {
    block.classList.remove('is-highlighted');
  }
  if (focusItemId) {
    const targetEl = document.getElementById(focusItemId);
    if (targetEl) {
      targetEl.classList.add('is-highlighted');
      requestAnimationFrame(() => {
        targetEl.scrollIntoView({ block: 'nearest' });
      });
    }
  }
}

dossierTabs.forEach((tab, idx) => {
  tab.addEventListener('click', () => {
    activateDossierTab(tab.dataset.tab);
  });
  tab.addEventListener('keydown', (event) => {
    let nextIdx = -1;
    if (event.key === 'ArrowRight') nextIdx = (idx + 1) % dossierTabs.length;
    else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + dossierTabs.length) % dossierTabs.length;
    else if (event.key === 'Home') nextIdx = 0;
    else if (event.key === 'End') nextIdx = dossierTabs.length - 1;
    if (nextIdx !== -1) {
      event.preventDefault();
      const nextTab = dossierTabs[nextIdx];
      activateDossierTab(nextTab.dataset.tab);
      nextTab.focus();
    }
  });
});

for (const trigger of dossierTriggers) {
  trigger.addEventListener('click', () => {
    if (!dossierDialog) return;
    activateDossierTab(trigger.dataset.dossier, trigger.dataset.focusItem || null);
    if (!dossierDialog.open) {
      dossierDialog.showModal();
    }
  });
}

// 5. Fallback Reveal when CSS Scroll-Driven view() is unsupported
if (
  !CSS.supports('(animation-timeline: view()) and (animation-range: entry)') &&
  !prefersReducedMotion &&
  'IntersectionObserver' in window
) {
  const revealTargets = Array.from(
    document.querySelectorAll('.poster-item, .poster-headline')
  );
  const revealObserver = new IntersectionObserver(
    (entries, observer) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          entry.target.classList.add('is-visible');
          observer.unobserve(entry.target);
        }
      }
    },
    { threshold: 0.12 }
  );

  for (const target of revealTargets) {
    target.classList.add('js-reveal');
    revealObserver.observe(target);
  }
}
