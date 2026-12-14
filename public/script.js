mapboxgl.accessToken = 'pk.eyJ1Ijoic2FmdXVhbm4iLCJhIjoiY214Z3owYm85MGJneDMwczR5dWl2ODAweiJ9.tOF-xbjOJXYTrj0nYzTZYA';

const DEFAULT_CENTER = [104.065, 1.015];
const DEFAULT_ZOOM = 9.6;

const CATEGORY_COLORS = {
  pulau: '#0d9488',
  kecamatan: '#0284c7',
  jembatan: '#ef4444',
  transport: '#8b5cf6'
};

const TRANS_BARELANG_COORDS = [
  [104.045, 1.125], [104.035, 1.045], [104.042, 0.981],
  [104.076, 0.958], [104.078, 0.939], [104.092, 0.916],
  [104.145, 0.875], [104.178, 0.808], [104.215, 0.745],
  [104.228, 0.692], [104.250, 0.655]
];

const CITY_BOUNDARY_COORDS = [[
  [103.77, 1.12], [103.89, 1.19], [104.06, 1.21], [104.18, 1.18],
  [104.26, 1.02], [104.29, 0.78], [104.28, 0.62], [104.17, 0.61],
  [104.04, 0.92], [103.89, 0.98], [103.77, 1.06], [103.77, 1.12]
]];

let map = null;
let dbTags = [];
let presetMarkers = [];
let measureMarkers = [];
let measureCoords = [];
let currentTool = 'pan';
let currentFilter = 'all';
let selectedTag = null;
let adminToken = localStorage.getItem('batam_admin_token') || null;
let forceShowAllPins = false;

// State Slider Foto & Keterangan
let currentSlideIndex = 0;
let activeSlidePhotos = [];
let dragStartX = null;
let dragDeltaX = 0;
let isDraggingSlide = false;

// ================= GERBANG AWAL & AUTH =================
function enterAsGuest() {
  const landing = document.getElementById('landingScreen');
  landing.classList.add('leaving');
  setTimeout(() => {
    landing.classList.add('hidden');
    landing.classList.remove('leaving');
    document.getElementById('appContainer').classList.remove('hidden');
    updateRoleUI();
    initMapIfNeeded();
  }, 320);
}

function openLoginModal() {
  document.getElementById('loginError').textContent = '';
  document.getElementById('loginModal').classList.add('show');
}

function closeLoginModal() {
  document.getElementById('loginModal').classList.remove('show');
}

async function handleAdminLogin(e) {
  e.preventDefault();
  const username = document.getElementById('adminUser').value.trim();
  const password = document.getElementById('adminPass').value;

  const res = await fetch('/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password })
  });

  const data = await res.json();
  if (!res.ok) {
    document.getElementById('loginError').textContent = data.error || 'Login gagal';
    return;
  }

  adminToken = data.token;
  localStorage.setItem('batam_admin_token', adminToken);
  closeLoginModal();
  document.getElementById('landingScreen').classList.add('hidden');
  document.getElementById('appContainer').classList.remove('hidden');
  updateRoleUI();
  initMapIfNeeded();
}

async function handleTopAuthAction() {
  if (adminToken) {
    await fetch('/api/logout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    adminToken = null;
    localStorage.removeItem('batam_admin_token');
    setTool('pan');
    updateRoleUI();
  } else {
    openLoginModal();
  }
}

function updateRoleUI() {
  const isAdmin = Boolean(adminToken);
  const roleBadge = document.getElementById('roleBadge');
  const authBtn = document.getElementById('authActionBtn');

  document.querySelectorAll('.admin-only').forEach(el => {
    el.classList.toggle('hidden', !isAdmin);
  });

  if (isAdmin) {
    roleBadge.textContent = 'MODE ADMIN';
    roleBadge.classList.add('admin-active');
    authBtn.textContent = '🚪 Logout Admin';
  } else {
    roleBadge.textContent = 'USER';
    roleBadge.classList.remove('admin-active');
    authBtn.textContent = '🔐 Admin Login';
  }
}

// ================= INISIALISASI PETA & DATABASE =================
function initMapIfNeeded() {
  if (map) {
    map.resize();
    loadTagsFromDatabase();
    return;
  }

  map = new mapboxgl.Map({
    container: 'map',
    style: 'mapbox://styles/mapbox/streets-v12',
    center: DEFAULT_CENTER,
    zoom: DEFAULT_ZOOM,
    zoomDampening: 0.65
  });

  map.on('load', async () => {
    filterNonBatamLabels();
    addOverlayLayers();
    await loadTagsFromDatabase();
  });

  map.on('style.load', () => {
    filterNonBatamLabels();
    addOverlayLayers();
    renderDatabaseMarkers();
    updateMeasureSource();
  });

  map.on('zoom', () => syncPinVisibilityByZoom());
  map.on('zoomend', () => {
    forceShowAllPins = false;
    syncPinVisibilityByZoom();
  });

  map.on('mousemove', (e) => {
    const { lng, lat } = e.lngLat;
    document.getElementById('coordReadout').textContent = `Koordinat: ${lat.toFixed(4)}° N, ${lng.toFixed(4)}° E`;
  });

  map.on('click', (e) => {
    const { lng, lat } = e.lngLat;

    if (currentTool === 'addTag' && adminToken) {
      document.getElementById('tagLat').value = lat.toFixed(6);
      document.getElementById('tagLon').value = lng.toFixed(6);
      document.getElementById('tagName').value = '';
      document.getElementById('tagDesc').value = '';
      document.getElementById('tagPhotoCaptions').value = '';
      document.getElementById('tagPhotos').value = '';
      document.getElementById('addTagModal').classList.add('show');
      return;
    }

    if (currentTool === 'measure') {
      measureCoords.push([lng, lat]);
      const el = document.createElement('div');
      el.className = 'user-pin';
      const m = new mapboxgl.Marker(el).setLngLat([lng, lat]).addTo(map);
      measureMarkers.push(m);
      updateMeasureSource();

      if (measureCoords.length >= 2) {
        const a = measureCoords[measureCoords.length - 2];
        const b = measureCoords[measureCoords.length - 1];
        const distKm = haversineKm(a[1], a[0], b[1], b[0]);
        document.getElementById('toolHint').textContent = `Jarak segmen terakhir: ${distKm.toFixed(2)} km`;
      }
    }
  });

  setupSliderGestures();
}

async function loadTagsFromDatabase() {
  const res = await fetch('/api/tags');
  dbTags = await res.json();
  renderDatabaseMarkers();
  renderList();

  if (selectedTag) {
    const updated = dbTags.find(t => t.id === selectedTag.id);
    if (updated) {
      selectedTag = updated;
      showPopup(updated, false);
    } else {
      closePopup();
    }
  }
}

function renderDatabaseMarkers() {
  presetMarkers.forEach(({ marker }) => marker.remove());
  presetMarkers = [];

  dbTags.forEach(tag => {
    const el = document.createElement('div');
    el.className = 'custom-pin';
    el.style.backgroundColor = tag.color || CATEGORY_COLORS[tag.category] || '#0284c7';
    el.title = tag.name;

    el.addEventListener('click', (e) => {
      e.stopPropagation();
      if (currentTool !== 'pan') return;
      showPopup(tag);
    });

    const marker = new mapboxgl.Marker(el)
      .setLngLat([tag.lon, tag.lat])
      .addTo(map);

    presetMarkers.push({ marker, el, loc: tag });
  });

  syncPinVisibilityByZoom();
}

// ================= KARTU DETAIL & SLIDER FOTO 2 KOLOM =================
function showPopup(tag, resetSlide = true) {
  selectedTag = tag;
  if (resetSlide) currentSlideIndex = 0;
  const color = tag.color || CATEGORY_COLORS[tag.category] || '#0284c7';

  document.getElementById('popupTitle').textContent = tag.name;
  const b = document.getElementById('popupBadge');
  b.textContent = tag.category.toUpperCase();
  b.style.background = color;
  document.getElementById('popupDesc').textContent = tag.description;
  document.getElementById('popupCoords').textContent = `${Number(tag.lat).toFixed(4)}° N, ${Number(tag.lon).toFixed(4)}° E`;

  const photoWrap = document.getElementById('popupPhotoWrap');
  const photoImg = document.getElementById('popupPhotoImg');
  const photoCount = document.getElementById('popupPhotoCount');

  if (tag.photos && tag.photos.length > 0) {
    photoImg.src = tag.photos[0].image_url;
    photoCount.textContent = `${tag.photos.length} Foto (Klik nama)`;
    photoWrap.classList.add('has-photo');
  } else {
    photoWrap.classList.remove('has-photo');
  }

  document.getElementById('popupCard').classList.add('show');
}

function closePopup() {
  selectedTag = null;
  document.getElementById('popupCard').classList.remove('show');
}

function openDetailGallery() {
  if (!selectedTag) return;
  const tag = selectedTag;
  const color = tag.color || CATEGORY_COLORS[tag.category] || '#0284c7';

  const badge = document.getElementById('galBadge');
  badge.textContent = tag.category.toUpperCase();
  badge.style.background = color;

  document.getElementById('galTitle').textContent = tag.name;
  document.getElementById('galDesc').textContent = tag.description;
  document.getElementById('galCoords').textContent = `${Number(tag.lat).toFixed(4)}° N, ${Number(tag.lon).toFixed(4)}° E`;

  activeSlidePhotos = Array.isArray(tag.photos) ? tag.photos : [];
  currentSlideIndex = Math.min(currentSlideIndex, Math.max(0, activeSlidePhotos.length - 1));

  renderSliderSlides();
  renderSliderDots();
  updateSliderPosition(true);

  document.getElementById('galleryModal').classList.add('show');
}

function closeGalleryModal() {
  document.getElementById('galleryModal').classList.remove('show');
}

function renderSliderSlides() {
  const track = document.getElementById('sliderTrack');
  const prevBtn = document.getElementById('prevSlideBtn');
  const nextBtn = document.getElementById('nextSlideBtn');
  const counter = document.getElementById('sliderCounter');

  track.innerHTML = '';

  if (activeSlidePhotos.length === 0) {
    track.innerHTML = `<div class="slide-empty">Belum ada foto yang diunggah untuk lokasi ini.${adminToken ? ' Gunakan form di kanan untuk mengunggah foto.' : ''}</div>`;
    prevBtn.classList.add('hidden');
    nextBtn.classList.add('hidden');
    counter.textContent = '0 / 0';
    return;
  }

  const showArrows = activeSlidePhotos.length > 1;
  prevBtn.classList.toggle('hidden', !showArrows);
  nextBtn.classList.toggle('hidden', !showArrows);

  activeSlidePhotos.forEach((photo, idx) => {
    const slide = document.createElement('div');
    slide.className = 'slide-item';
    slide.innerHTML = `<img src="${photo.image_url}" alt="${selectedTag.name} - Foto ${idx + 1}" />`;
    track.appendChild(slide);
  });
}

function renderSliderDots() {
  const dotsWrap = document.getElementById('sliderDots');
  dotsWrap.innerHTML = '';

  if (activeSlidePhotos.length <= 1) return;

  activeSlidePhotos.forEach((_, idx) => {
    const dot = document.createElement('button');
    dot.type = 'button';
    dot.className = `slider-dot ${idx === currentSlideIndex ? 'active' : ''}`;
    dot.setAttribute('aria-label', `Foto ke-${idx + 1}`);
    dot.onclick = () => goToSlide(idx);
    dotsWrap.appendChild(dot);
  });
}

function goToSlide(index) {
  if (activeSlidePhotos.length === 0) {
    updateCaptionPanel();
    return;
  }
  const total = activeSlidePhotos.length;
  currentSlideIndex = ((index % total) + total) % total;
  updateSliderPosition(false);
}

function nextSlide() {
  goToSlide(currentSlideIndex + 1);
}

function prevSlide() {
  goToSlide(currentSlideIndex - 1);
}

function updateSliderPosition(skipCaptionAnim = false) {
  const track = document.getElementById('sliderTrack');
  const counter = document.getElementById('sliderCounter');

  track.classList.remove('dragging');
  track.style.transform = `translateX(-${currentSlideIndex * 100}%)`;

  if (activeSlidePhotos.length > 0) {
    counter.textContent = `${currentSlideIndex + 1} / ${activeSlidePhotos.length}`;
  }

  document.querySelectorAll('.slider-dot').forEach((dot, idx) => {
    dot.classList.toggle('active', idx === currentSlideIndex);
  });

  updateCaptionPanel(skipCaptionAnim);
}

function updateCaptionPanel(skipAnim = false) {
  const captionBox = document.querySelector('.photo-caption-box');
  const captionText = document.getElementById('activePhotoCaption');

  if (!skipAnim && captionBox) {
    captionBox.classList.add('updating');
  }

  setTimeout(() => {
    if (activeSlidePhotos.length === 0) {
      captionText.textContent = selectedTag ? selectedTag.description : '-';
    } else {
      const currentPhoto = activeSlidePhotos[currentSlideIndex];
      captionText.textContent =
        (currentPhoto.caption && currentPhoto.caption.trim()) ||
        (selectedTag && selectedTag.description) ||
        `Foto ${currentSlideIndex + 1}`;
    }
    if (captionBox) captionBox.classList.remove('updating');
  }, skipAnim ? 0 : 110);
}

function setupSliderGestures() {
  const viewport = document.getElementById('sliderViewport');
  const track = document.getElementById('sliderTrack');

  const onStart = (clientX) => {
    if (activeSlidePhotos.length <= 1) return;
    isDraggingSlide = true;
    dragStartX = clientX;
    dragDeltaX = 0;
    track.classList.add('dragging');
  };

  const onMove = (clientX) => {
    if (!isDraggingSlide) return;
    dragDeltaX = clientX - dragStartX;
    const width = viewport.clientWidth || 1;
    const offsetPercent = -(currentSlideIndex * 100) + (dragDeltaX / width) * 100;
    track.style.transform = `translateX(${offsetPercent}%)`;
  };

  const onEnd = () => {
    if (!isDraggingSlide) return;
    isDraggingSlide = false;
    track.classList.remove('dragging');
    const threshold = 55;
    if (dragDeltaX < -threshold) {
      nextSlide();
    } else if (dragDeltaX > threshold) {
      prevSlide();
    } else {
      updateSliderPosition(true);
    }
    dragDeltaX = 0;
  };

  viewport.addEventListener('touchstart', e => onStart(e.touches[0].clientX), { passive: true });
  viewport.addEventListener('touchmove', e => onMove(e.touches[0].clientX), { passive: true });
  viewport.addEventListener('touchend', onEnd);

  viewport.addEventListener('mousedown', e => onStart(e.clientX));
  window.addEventListener('mousemove', e => {
    if (isDraggingSlide) onMove(e.clientX);
  });
  window.addEventListener('mouseup', onEnd);
}

// ================= CRUD ADMIN KE DATABASE =================
function closeAddTagModal() {
  document.getElementById('addTagModal').classList.remove('show');
}

async function handleCreateTag(e) {
  e.preventDefault();
  if (!adminToken) return;

  const category = document.getElementById('tagCategory').value;
  const rawCaptions = document.getElementById('tagPhotoCaptions').value
    .split('\n')
    .map(s => s.trim())
    .filter(Boolean);

  const formData = new FormData();
  formData.append('name', document.getElementById('tagName').value.trim());
  formData.append('category', category);
  formData.append('color', CATEGORY_COLORS[category] || '#0284c7');
  formData.append('lat', document.getElementById('tagLat').value);
  formData.append('lon', document.getElementById('tagLon').value);
  formData.append('min_zoom', document.getElementById('tagMinZoom').value);
  formData.append('description', document.getElementById('tagDesc').value.trim());
  formData.append('captions', JSON.stringify(rawCaptions));

  const files = document.getElementById('tagPhotos').files;
  for (let i = 0; i < files.length; i++) {
    formData.append('photos', files[i]);
  }

  const res = await fetch('/api/tags', {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: formData
  });

  if (res.ok) {
    closeAddTagModal();
    setTool('pan');
    await loadTagsFromDatabase();
  } else {
    const err = await res.json();
    alert(err.error || 'Gagal menyimpan tag.');
  }
}

async function handleAppendPhotos(e) {
  e.preventDefault();
  if (!adminToken || !selectedTag) return;

  const files = document.getElementById('appendPhotoFiles').files;
  const caption = document.getElementById('appendPhotoCaption').value.trim();
  const formData = new FormData();
  formData.append('caption', caption);
  for (let i = 0; i < files.length; i++) {
    formData.append('photos', files[i]);
  }

  const res = await fetch(`/api/tags/${selectedTag.id}/photos`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: formData
  });

  if (res.ok) {
    document.getElementById('appendPhotoFiles').value = '';
    document.getElementById('appendPhotoCaption').value = '';
    await loadTagsFromDatabase();
    openDetailGallery();
  }
}

async function deleteCurrentTag() {
  if (!adminToken || !selectedTag) return;
  if (!confirm(`Hapus tag "${selectedTag.name}" beserta seluruh fotonya dari database?`)) return;

  const res = await fetch(`/api/tags/${selectedTag.id}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${adminToken}` }
  });

  if (res.ok) {
    closePopup();
    await loadTagsFromDatabase();
  }
}

// ================= SIDEBAR, FILTER & ANIMASI ZOOM =================
function renderList() {
  const list = document.getElementById('locationList');
  const q = document.getElementById('searchInput').value.toLowerCase();
  list.innerHTML = '';

  const filtered = dbTags
    .filter(item => currentFilter === 'all' || item.category === currentFilter)
    .filter(item => item.name.toLowerCase().includes(q) || item.description.toLowerCase().includes(q));

  if (filtered.length === 0) {
    list.innerHTML = '<div style="padding:12px;font-size:12px;color:var(--text-muted);">Belum ada data tag di database.</div>';
  }

  filtered.forEach(item => {
    const div = document.createElement('div');
    div.className = 'loc-item';
    div.innerHTML = `
      <span class="loc-dot" style="background:${item.color}"></span>
      <div>
        <div class="loc-title">${item.name}</div>
        <div class="loc-sub">${item.category.toUpperCase()} • ${Number(item.lat).toFixed(3)}° N, ${Number(item.lon).toFixed(3)}° E</div>
      </div>
    `;
    div.onclick = () => {
      forceShowAllPins = true;
      map.flyTo({
        center: [item.lon, item.lat],
        zoom: item.zoom || 12.5,
        duration: 950,
        easing: easeOutCubic
      });
      syncPinVisibilityByZoom(item.name);
      showPopup(item);
    };
    list.appendChild(div);
  });

  syncPinVisibilityByZoom();
}

function syncPinVisibilityByZoom(selectedName = null) {
  if (!map) return;
  const z = map.getZoom();
  const q = document.getElementById('searchInput').value.trim().toLowerCase();
  let revealDelayIndex = 0;

  presetMarkers.forEach(({ el, loc }) => {
    const matchesFilter = currentFilter === 'all' || loc.category === currentFilter;
    const matchesSearch = !q || loc.name.toLowerCase().includes(q) || loc.description.toLowerCase().includes(q);
    const matchesZoom = forceShowAllPins || Boolean(q) || loc.name === selectedName || z >= (loc.min_zoom || 0);
    const shouldShow = matchesFilter && matchesSearch && matchesZoom;

    if (shouldShow && !el.classList.contains('pin-visible')) {
      el.style.transitionDelay = `${Math.min(revealDelayIndex * 28, 280)}ms`;
      revealDelayIndex++;
      requestAnimationFrame(() => el.classList.add('pin-visible'));
    } else if (!shouldShow && el.classList.contains('pin-visible')) {
      el.style.transitionDelay = '0ms';
      el.classList.remove('pin-visible');
    }
  });
}

function filterNonBatamLabels() {
  const layers = map.getStyle().layers || [];
  layers.forEach(layer => {
    if (layer.type === 'symbol' && layer.layout && layer.layout['text-field']) {
      if (
        layer.id.includes('country') ||
        layer.id.includes('state') ||
        layer.id.includes('settlement-subdivision') ||
        layer.id.includes('place')
      ) {
        map.setLayoutProperty(layer.id, 'visibility', 'none');
      }
    }
  });
}

function addOverlayLayers() {
  if (!map.getSource('trans-barelang')) {
    map.addSource('trans-barelang', {
      type: 'geojson',
      data: { type: 'Feature', geometry: { type: 'LineString', coordinates: TRANS_BARELANG_COORDS } }
    });
    map.addLayer({
      id: 'trans-barelang-line',
      type: 'line',
      source: 'trans-barelang',
      paint: { 'line-color': '#f59e0b', 'line-width': 4, 'line-opacity': 0.9 }
    });
  }

  if (!map.getSource('city-boundary')) {
    map.addSource('city-boundary', {
      type: 'geojson',
      data: { type: 'Feature', geometry: { type: 'Polygon', coordinates: CITY_BOUNDARY_COORDS } }
    });
    map.addLayer({
      id: 'city-boundary-line',
      type: 'line',
      source: 'city-boundary',
      paint: { 'line-color': '#ef4444', 'line-width': 2, 'line-dasharray': [3, 2] }
    });
  }

  if (!map.getSource('user-measure')) {
    map.addSource('user-measure', {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] }
    });
    map.addLayer({
      id: 'user-measure-line',
      type: 'line',
      source: 'user-measure',
      paint: { 'line-color': '#f59e0b', 'line-width': 3, 'line-dasharray': [2, 2] }
    });
  }

  toggleLayers();
}

function updateMeasureSource() {
  const src = map && map.getSource('user-measure');
  if (!src) return;
  const features = measureCoords.length >= 2 ? [{
    type: 'Feature',
    geometry: { type: 'LineString', coordinates: measureCoords }
  }] : [];
  src.setData({ type: 'FeatureCollection', features });
}

function clearMeasure() {
  measureMarkers.forEach(m => m.remove());
  measureMarkers = [];
  measureCoords = [];
  updateMeasureSource();
}

function setFilter(cat, el) {
  currentFilter = cat;
  document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
  el.classList.add('active');
  renderList();
}

function toggleLayers() {
  if (!map) return;
  const roadVis = document.getElementById('chkRoad').checked ? 'visible' : 'none';
  const boundVis = document.getElementById('chkBoundary').checked ? 'visible' : 'none';
  if (map.getLayer('trans-barelang-line')) map.setLayoutProperty('trans-barelang-line', 'visibility', roadVis);
  if (map.getLayer('city-boundary-line')) map.setLayoutProperty('city-boundary-line', 'visibility', boundVis);
}

function changeMapStyle(styleUrl) {
  map.setStyle(styleUrl);
  document.body.classList.toggle('theme-dark-ui', styleUrl.includes('dark-v11'));
}

function easeOutCubic(t) { return 1 - Math.pow(1 - t, 3); }
function smoothZoomIn() { map.easeTo({ zoom: Math.min(map.getZoom() + 1.15, 18), duration: 520, easing: easeOutCubic }); }
function smoothZoomOut() { map.easeTo({ zoom: Math.max(map.getZoom() - 1.15, 4), duration: 520, easing: easeOutCubic }); }
function resetView() { map.flyTo({ center: DEFAULT_CENTER, zoom: DEFAULT_ZOOM, duration: 900, easing: easeOutCubic }); }
function toggleSidebar() { document.getElementById('sidebar').classList.toggle('collapsed'); }

function setTool(tool) {
  currentTool = tool;
  document.querySelectorAll('.toolbar .tool-btn').forEach(b => b.classList.remove('active'));
  if (tool === 'pan') {
    document.getElementById('modePan').classList.add('active');
    document.getElementById('toolHint').textContent = 'Mode: Geser Peta & Klik Tag untuk detail';
  } else if (tool === 'addTag') {
    document.getElementById('modeAddTag').classList.add('active');
    document.getElementById('toolHint').textContent = 'Mode Admin: Klik titik di peta untuk menambah Tag baru ke Database';
  } else if (tool === 'measure') {
    document.getElementById('modeMeasure').classList.add('active');
    document.getElementById('toolHint').textContent = 'Mode Ukur: Klik titik awal lalu titik tujuan';
  }
}

function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}