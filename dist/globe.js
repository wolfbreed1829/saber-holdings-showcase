/* Surface photography: NASA Blue Marble, 2002. NASA/Goddard Space Flight Center,
   Reto Stöckli and Robert Simmon. The local equirectangular mosaic includes cloud cover.
   https://assets.science.nasa.gov/content/dam/science/esd/eo/content-feature/bluemarble/images/land_ocean_ice_cloud_2048.jpg */
(() => {
  "use strict";

  const canvas = document.getElementById("globe");
  const context = canvas && canvas.getContext("2d");
  if (!context) return;
  const textureURL = new URL("./assets/earth-day.webp", document.currentScript.src);
  const pause = document.getElementById("pause-globe");
  const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  let paused = motion.matches;
  const turn = 2 * Math.PI;
  const cameraLatitude = 18 * Math.PI / 180;
  const speed = 4;
  const frameInterval = 1000 / 24;
  const rbMask = 0x00ff00ff;
  let longitude = -23;
  let width, height, texture;
  let frame, pixels, projectedU, textureRow, latitudeFraction, light, air, specular;
  let rowStart, rowEnd;
  let side = 0;
  let visible = true;
  let lastFrame = 0;
  let request = 0;

  function resize() {
    const bounds = canvas.getBoundingClientRect();
    const ratio = Math.min(window.devicePixelRatio || 1, 1.75);
    const next = Math.min(768, Math.round(Math.min(bounds.width, bounds.height) * ratio));
    if (next < 2 || next === side) return;
    side = next;
    canvas.width = side;
    canvas.height = side;
    frame = context.createImageData(side, side);
    pixels = new Uint32Array(frame.data.buffer);
    const count = side * side;
    projectedU = new Int32Array(count);
    textureRow = new Uint32Array(count);
    latitudeFraction = new Uint8Array(count);
    light = new Uint16Array(count);
    air = new Uint32Array(count);
    specular = new Uint8Array(count);
    rowStart = new Uint32Array(side);
    rowEnd = new Uint32Array(side);
    project();
    draw();
    schedule();
  }

  // Only longitude varies during rotation. Cache the inverse orthographic projection,
  // sunlight and atmospheric path length for each visible pixel when the viewport changes.
  function project() {
    const center = side / 2;
    const radius = side * 0.45;
    const cosPitch = Math.cos(cameraLatitude), sinPitch = Math.sin(cameraLatitude);
    const halo = 1.039;
    for (let y = 0; y < side; y++) {
      const north = (center - y - 0.5) / radius;
      if (Math.abs(north) >= halo) continue;
      const extent = radius * Math.sqrt(halo * halo - north * north);
      const start = Math.max(0, Math.ceil(center - extent - 0.5));
      const end = Math.min(side, Math.floor(center + extent - 0.5) + 1);
      for (let x = start; x < end; x++) {
        const i = y * side + x;
        const east = (x + 0.5 - center) / radius;
        const squared = north * north + east * east;
        if (squared >= 1) {
          const distance = (Math.sqrt(squared) - 1) * radius;
          const decay = Math.exp(-distance / Math.max(0.7, radius * 0.005));
          const facingSun = Math.max(0.05, -0.78 * east + 0.35 * north);
          const alpha = Math.round(155 * (0.1 + 0.9 * facingSun) * decay);
          pixels[i] = (alpha << 24) | (238 << 16) | (147 << 8) | 62;
          continue;
        }
        if (!rowStart[y]) rowStart[y] = i;
        rowEnd[y] = i + 1;
        const depth = Math.sqrt(1 - squared);
        const lat = Math.asin(Math.max(-1, Math.min(1, north * cosPitch + depth * sinPitch)));
        const lon = Math.atan2(east, depth * cosPitch - north * sinPitch);
        const v = Math.max(0, Math.min(height - 1.001, (0.5 - lat / Math.PI) * height - 0.5));
        projectedU[i] = Math.round(((lon / turn + 0.5) * width - 0.5) * 16);
        textureRow[i] = Math.floor(v) * width;
        latitudeFraction[i] = Math.floor((v - Math.floor(v)) * 16);

        const incidence = -0.764 * east + 0.35 * north + 0.542 * depth;
        // The texture is in sRGB. Gamma-encode the illumination before modulating it.
        const irradiance = 0.012 + 0.022 * depth + 1.04 * Math.max(0, incidence);
        light[i] = Math.round(256 * Math.pow(irradiance, 1 / 2.2));
        const day = Math.max(0.04, Math.min(1, (incidence + 0.13) * 2.6));
        const limb = Math.pow(1 - depth, 2.2);
        const scattering = (0.014 + 0.5 * limb + 0.44 * Math.pow(limb, 3)) * day;
        const aRed = Math.round(63 * scattering);
        const aGreen = Math.round(121 * scattering);
        const aBlue = Math.round(187 * scattering + 2 * depth);
        air[i] = aRed | (aGreen << 8) | (aBlue << 16);
        const reflected = Math.max(0, -0.435 * east + 0.199 * north + 0.878 * depth);
        specular[i] = Math.round(21 * Math.pow(reflected, 49));
      }
    }
  }

  function draw() {
    if (!side) return;
    const wrap = width * 16;
    const rotation = Math.round(longitude * wrap / 360);
    for (let y = 0; y < side; y++) {
      for (let i = rowStart[y], end = rowEnd[y]; i < end; i++) {
        let u = projectedU[i] + rotation;
        if (u < 0) u += wrap;
        else if (u >= wrap) u -= wrap;
        const x0 = u >>> 4, x1 = x0 + 1 === width ? 0 : x0 + 1;
        const fx = u & 15, fy = latitudeFraction[i];
        const top = textureRow[i], bottom = top + width;
        const a = texture[top + x0], b = texture[top + x1];
        const c = texture[bottom + x0], d = texture[bottom + x1];

        // Bilinear interpolation; filter red and blue together in parallel 16-bit lanes.
        const topRB = ((((a & rbMask) * (16 - fx) + (b & rbMask) * fx) >>> 4) & rbMask);
        const bottomRB = ((((c & rbMask) * (16 - fx) + (d & rbMask) * fx) >>> 4) & rbMask);
        const rb = ((topRB * (16 - fy) + bottomRB * fy) >>> 4) & rbMask;
        const topGreen = ((a >>> 8) & 255) * (16 - fx) + ((b >>> 8) & 255) * fx;
        const bottomGreen = ((c >>> 8) & 255) * (16 - fx) + ((d >>> 8) & 255) * fx;
        const green = (topGreen * (16 - fy) + bottomGreen * fy) >>> 8;
        const red = rb & 255, blue = rb >>> 16;
        // Confine the smooth solar glint to dark blue water. Bright clouds stay matte.
        const ocean = Math.min(1, Math.max(0, (blue - red - 10) / 45)) * Math.max(0, 1 - green / 145);
        const glint = specular[i] * ocean;
        const sun = light[i], haze = air[i];
        const r = Math.min(255, ((red * sun) >>> 8) + (haze & 255) + glint);
        const g = Math.min(255, ((green * sun) >>> 8) + ((haze >>> 8) & 255) + glint * 0.92);
        const bOut = Math.min(255, ((blue * sun) >>> 8) + (haze >>> 16) + glint * 0.78);
        pixels[i] = (255 << 24) | (bOut << 16) | (g << 8) | r;
      }
    }
    context.putImageData(frame, 0, 0);
    if (canvas.dataset.ready !== "true") {
      canvas.dataset.ready = "true";
      if (pause) pause.hidden = false;
    }
  }

  function mayRotate() {
    return side > 0 && visible && !document.hidden && !paused;
  }

  function tick(now) {
    request = 0;
    if (!mayRotate()) {
      lastFrame = 0;
      return;
    }
    if (!lastFrame) lastFrame = now;
    const elapsed = now - lastFrame;
    if (elapsed >= frameInterval) {
      longitude += Math.min(elapsed, 100) * speed / 1000;
      if (longitude > 180) longitude -= 360;
      lastFrame = now;
      draw();
    }
    request = requestAnimationFrame(tick);
  }

  function schedule() {
    if (request) cancelAnimationFrame(request);
    request = 0;
    lastFrame = 0;
    if (mayRotate()) request = requestAnimationFrame(tick);
  }

  function setPaused(value) {
    paused = value;
    if (pause) {
      pause.dataset.paused = String(paused);
      pause.textContent = paused ? "Resume rotation" : "Pause rotation";
    }
    schedule();
  }

  function start() {
    setPaused(motion.matches);
    if (pause) pause.addEventListener("click", () => setPaused(!paused));
    motion.addEventListener("change", () => setPaused(motion.matches));
    document.addEventListener("visibilitychange", schedule);
    if ("IntersectionObserver" in window) {
      new IntersectionObserver(entries => {
        visible = entries[0].isIntersecting;
        schedule();
      }).observe(canvas);
    }
    if ("ResizeObserver" in window) new ResizeObserver(resize).observe(canvas);
    window.addEventListener("resize", resize);
    resize();
  }

  async function loadSurface() {
    const image = new Image();
    image.src = textureURL.href;
    await image.decode();
    width = image.naturalWidth;
    height = image.naturalHeight;
    const atlas = document.createElement("canvas");
    atlas.width = width;
    atlas.height = height;
    const reader = atlas.getContext("2d", {willReadFrequently: true});
    if (!reader) return;
    reader.drawImage(image, 0, 0);
    texture = new Uint32Array(reader.getImageData(0, 0, width, height).data.buffer);
    atlas.width = atlas.height = 1;
    start();
  }

  // A failed texture load leaves the static photograph visible and the controls hidden.
  loadSurface().catch(() => {});
})();
