// Name: Sprite Skin Shaders Pro v7.2 Lock
// ID: spriteSkinShadersProV6HD
// Description: Calidad 1x fija, bloqueo síncrono de skin al cambiar disfraz (sin parpadeo en por siempre), precarga y glitch aleatorio real.
// License: MIT

(function (Scratch) {
  'use strict';

  if (!Scratch.extensions.unsandboxed) {
    throw new Error('Sprite Skin Shaders Pro v7.2 Lock requiere "Ejecutar sin sandbox".');
  }

  const vm = Scratch.vm;
  const renderer = vm.renderer;

  const originalSkins = new Map();
  const spriteState = new Map();
  // targetId -> Map(costumeIndex -> skinId)
  const targetCostumeSkins = new Map();
  const skinCache = new Map();
  const appliedSkins = new Set();
  const imageCache = new Map();
  const drawableToTarget = new Map();

  const workCanvas = document.createElement('canvas');
  const workCtx = workCanvas.getContext('2d', { willReadFrequently: true });

  const pxCanvas = document.createElement('canvas');
  const pxCtx = pxCanvas.getContext('2d', { willReadFrequently: true });

  function defaultState() {
    return {
      chroma: 0,
      chromaAlpha: 85,
      glitchMin: 0,
      glitchMax: 0,
      glitchSeed: 0,     // 0 = aleatorio real al tocar el bloque
      scanlines: 0,
      vignette: 0,
      outline: 0,
      outlineColor: '#ffffff',
      flash: 0,
      opacity: 100,
      pixelate: 0,
      grayscale: 0,
      invert: 0,
      sepia: 0,
      contrast: 100,
      saturate: 100,
      tint: '#ff0055',
      tintAmount: 0,
      _randSeed: 1
    };
  }

  function hexToRgb(hex) {
    const clean = String(hex || '#ffffff').replace('#', '');
    if (clean.length !== 6) return { r: 255, g: 255, b: 255 };
    const num = parseInt(clean, 16);
    if (Number.isNaN(num)) return { r: 255, g: 255, b: 255 };
    return { r: (num >> 16) & 255, g: (num >> 8) & 255, b: num & 255 };
  }

  function clampByte(n) {
    return n < 0 ? 0 : n > 255 ? 255 : n | 0;
  }

  function seededRand(seed) {
    const x = Math.sin(seed * 91.3458 + 17.13) * 47453.5453;
    return x - Math.floor(x);
  }

  function randomBetween(min, max, seed) {
    const a = Number(min) || 0;
    const b = Number(max) || 0;
    const low = Math.min(a, b);
    const high = Math.max(a, b);
    if (low === high) return low;
    return low + seededRand(seed) * (high - low);
  }

  function getCostumeDataURLForIndex(target, costumeIndex) {
    const costumes = target.sprite && target.sprite.costumes_;
    if (!costumes || !costumes[costumeIndex]) return null;
    const costume = costumes[costumeIndex];

    if (costume.asset && typeof costume.asset.encodeDataURI === 'function') {
      return costume.asset.encodeDataURI();
    }
    if (costumeIndex === target.currentCostume) {
      const drawable = renderer._allDrawables && renderer._allDrawables[target.drawableID];
      if (drawable && drawable._skin && drawable._skin._canvas) {
        return drawable._skin._canvas.toDataURL('image/png');
      }
    }
    return null;
  }

  function loadImageCached(src) {
    if (imageCache.has(src)) {
      const cached = imageCache.get(src);
      if (cached.complete && cached.naturalWidth > 0) return Promise.resolve(cached);
    }
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        imageCache.set(src, img);
        resolve(img);
      };
      img.onerror = reject;
      img.src = src;
    });
  }

  function registerBitmapSkinFromCanvas(canvas, cx, cy) {
    if (typeof renderer.createBitmapSkin === 'function') {
      const id = renderer.createBitmapSkin(canvas, 1, [cx, cy]);
      if (id !== null && id !== undefined) appliedSkins.add(id);
      return id;
    }
    return null;
  }

  function applyChromaticRGB(ctx, sourceCanvas, w, h, offset, chromaAlphaPct) {
    const shift = Math.round(offset);
    if (shift === 0) {
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(sourceCanvas, 0, 0);
      return;
    }

    const tmp = document.createElement('canvas');
    tmp.width = w;
    tmp.height = h;
    const tctx = tmp.getContext('2d', { willReadFrequently: true });
    tctx.drawImage(sourceCanvas, 0, 0);
    const src = tctx.getImageData(0, 0, w, h).data;

    const out = ctx.createImageData(w, h);
    const dst = out.data;
    const mix = Math.max(0, Math.min(1, (chromaAlphaPct ?? 85) / 100));

    const sampleChannel = (x, y, ch) => {
      if (x < 0 || x >= w || y < 0 || y >= h) return 0;
      return src[(y * w + x) * 4 + ch];
    };
    const sampleAlpha = (x, y) => {
      if (x < 0 || x >= w || y < 0 || y >= h) return 0;
      return src[(y * w + x) * 4 + 3];
    };

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        const r = src[idx] + (sampleChannel(x + shift, y, 0) - src[idx]) * mix;
        const g = src[idx + 1];
        const b = src[idx + 2] + (sampleChannel(x - shift, y, 2) - src[idx + 2]) * mix;
        const edgeA = Math.max(
          src[idx + 3],
          sampleAlpha(x + shift, y) * mix * 0.75,
          sampleAlpha(x - shift, y) * mix * 0.75
        );
        dst[idx] = clampByte(r);
        dst[idx + 1] = clampByte(g);
        dst[idx + 2] = clampByte(b);
        dst[idx + 3] = clampByte(edgeA);
      }
    }
    ctx.clearRect(0, 0, w, h);
    ctx.putImageData(out, 0, 0);
  }

  function applyGlitchSlices(ctx, w, h, intensity, seed) {
    const amt = Math.max(0, Math.min(100, intensity || 0));
    if (amt <= 0) return;

    const slices = Math.max(2, Math.min(18, Math.round(amt / 6)));
    const maxShift = Math.max(2, Math.round((amt / 100) * (w * 0.16)));

    const snap = document.createElement('canvas');
    snap.width = w;
    snap.height = h;
    snap.getContext('2d').drawImage(ctx.canvas, 0, 0);

    ctx.save();
    for (let i = 0; i < slices; i++) {
      const r1 = seededRand(seed * 13 + i * 3.1);
      const r2 = seededRand(seed * 29 + i * 7.7);
      const r3 = seededRand(seed * 47 + i * 11.3);
      const sy = Math.floor(r1 * h);
      const sh = Math.max(2, Math.floor(r2 * Math.max(6, h * 0.12)));
      const dx = Math.round((r3 * 2 - 1) * maxShift);
      ctx.clearRect(0, sy, w, sh);
      ctx.globalAlpha = 0.95;
      ctx.drawImage(snap, 0, sy, w, sh, dx, sy, w, sh);
    }
    ctx.restore();
  }

  function applyScanlinesAndVignette(ctx, baseCanvas, w, h, cfg) {
    if (cfg.scanlines > 0) {
      const alpha = Math.min(0.85, (cfg.scanlines / 100) * 0.75);
      const overlay = document.createElement('canvas');
      overlay.width = w;
      overlay.height = h;
      const octx = overlay.getContext('2d');
      octx.fillStyle = `rgba(0, 0, 0, ${alpha})`;
      for (let y = 0; y < h; y += 3) octx.fillRect(0, y, w, 1);
      octx.globalCompositeOperation = 'destination-in';
      octx.drawImage(baseCanvas, 0, 0);
      ctx.drawImage(overlay, 0, 0);
    }
    if (cfg.vignette > 0) {
      const alpha = Math.min(0.95, cfg.vignette / 100);
      const overlay = document.createElement('canvas');
      overlay.width = w;
      overlay.height = h;
      const octx = overlay.getContext('2d');
      const grad = octx.createRadialGradient(
        w * 0.5, h * 0.5, Math.min(w, h) * 0.15,
        w * 0.5, h * 0.5, Math.max(w, h) * 0.65
      );
      grad.addColorStop(0, 'rgba(0,0,0,0)');
      grad.addColorStop(1, `rgba(0,0,0,${alpha})`);
      octx.fillStyle = grad;
      octx.fillRect(0, 0, w, h);
      octx.globalCompositeOperation = 'destination-in';
      octx.drawImage(baseCanvas, 0, 0);
      ctx.drawImage(overlay, 0, 0);
    }
  }

  function applyPixelDataShaders(ctx, w, h, cfg) {
    const imgData = ctx.getImageData(0, 0, w, h);
    const d = imgData.data;

    const grayAmt = Math.max(0, Math.min(1, (cfg.grayscale || 0) / 100));
    const invAmt = Math.max(0, Math.min(1, (cfg.invert || 0) / 100));
    const sepAmt = Math.max(0, Math.min(1, (cfg.sepia || 0) / 100));
    const contrastVal = cfg.contrast ?? 100;
    const contrastFactor = (259 * (contrastVal - 100 + 255)) / (255 * (259 - (contrastVal - 100)));
    const satAmt = (cfg.saturate ?? 100) / 100;
    const tintAmt = Math.max(0, Math.min(1, (cfg.tintAmount || 0) / 100));
    const tintRgb = hexToRgb(cfg.tint);
    const alphaMul = Math.max(0, Math.min(1, (cfg.opacity ?? 100) / 100));

    const needsColorPass =
      grayAmt > 0 || invAmt > 0 || sepAmt > 0 || contrastVal !== 100 || satAmt !== 1 || tintAmt > 0;

    for (let i = 0; i < d.length; i += 4) {
      const a = d[i + 3];
      if (a === 0) continue;
      if (needsColorPass) {
        let r = d[i], g = d[i + 1], b = d[i + 2];
        if (contrastVal !== 100) {
          r = clampByte(contrastFactor * (r - 128) + 128);
          g = clampByte(contrastFactor * (g - 128) + 128);
          b = clampByte(contrastFactor * (b - 128) + 128);
        }
        if (satAmt !== 1) {
          const lum = 0.299 * r + 0.587 * g + 0.114 * b;
          r = lum + (r - lum) * satAmt;
          g = lum + (g - lum) * satAmt;
          b = lum + (b - lum) * satAmt;
        }
        if (grayAmt > 0) {
          const lum = 0.299 * r + 0.587 * g + 0.114 * b;
          r += (lum - r) * grayAmt; g += (lum - g) * grayAmt; b += (lum - b) * grayAmt;
        }
        if (sepAmt > 0) {
          const sr = 0.393 * r + 0.769 * g + 0.189 * b;
          const sg = 0.349 * r + 0.686 * g + 0.168 * b;
          const sb = 0.272 * r + 0.534 * g + 0.131 * b;
          r += (sr - r) * sepAmt; g += (sg - g) * sepAmt; b += (sb - b) * sepAmt;
        }
        if (invAmt > 0) {
          r += (255 - 2 * r) * invAmt; g += (255 - 2 * g) * invAmt; b += (255 - 2 * b) * invAmt;
        }
        if (tintAmt > 0) {
          r += (tintRgb.r - r) * tintAmt; g += (tintRgb.g - g) * tintAmt; b += (tintRgb.b - b) * tintAmt;
        }
        d[i] = clampByte(r); d[i + 1] = clampByte(g); d[i + 2] = clampByte(b);
      }
      if (alphaMul < 1) d[i + 3] = clampByte(a * alphaMul);
    }
    ctx.putImageData(imgData, 0, 0);
  }

  function getSignature(target, costumeIndex, cfg, activeSeed, glitchBucket) {
    const costume = target.sprite.costumes_[costumeIndex];
    return [
      costume ? (costume.assetId || costumeIndex) : costumeIndex,
      cfg.chroma, cfg.chromaAlpha, glitchBucket, activeSeed,
      cfg.scanlines, cfg.vignette, cfg.outline, cfg.outlineColor,
      cfg.flash, cfg.opacity, cfg.pixelate, cfg.grayscale, cfg.invert,
      cfg.sepia, cfg.contrast, cfg.saturate, cfg.tint, cfg.tintAmount
    ].join('|');
  }

  async function buildShadedSkinForCostume(target, costumeIndex, cfg, activeSeed) {
    const costume = target.sprite.costumes_[costumeIndex];
    const dataUrl = getCostumeDataURLForIndex(target, costumeIndex);
    if (!dataUrl || !costume) return null;

    const isGlitchOn = cfg.glitchMin > 0 || cfg.glitchMax > 0;
    const glitchBucket = isGlitchOn ? Math.round(randomBetween(cfg.glitchMin, cfg.glitchMax, activeSeed)) : 0;
    const sig = getSignature(target, costumeIndex, cfg, activeSeed, glitchBucket);

    if (skinCache.has(sig)) return skinCache.get(sig);

    const img = await loadImageCached(dataUrl);
    const pad = Math.ceil(
      Math.max(Math.abs(cfg.chroma) * 2, cfg.outline * 2, (glitchBucket / 100) * img.width * 0.2, 8)
    );
    const w = img.width + pad * 2;
    const h = img.height + pad * 2;

    const baseCanvas = document.createElement('canvas');
    baseCanvas.width = w;
    baseCanvas.height = h;
    const baseCtx = baseCanvas.getContext('2d');
    baseCtx.clearRect(0, 0, w, h);

    if (cfg.pixelate > 1) {
      const block = Math.max(2, Math.floor(cfg.pixelate));
      const sw = Math.max(1, Math.floor(w / block));
      const sh = Math.max(1, Math.floor(h / block));
      pxCanvas.width = sw;
      pxCanvas.height = sh;
      pxCtx.clearRect(0, 0, sw, sh);
      pxCtx.imageSmoothingEnabled = false;
      pxCtx.drawImage(img, pad, pad, img.width, img.height, 0, 0, sw, sh);

      baseCtx.imageSmoothingEnabled = false;
      baseCtx.drawImage(pxCanvas, 0, 0, sw, sh, 0, 0, w, h);
    } else {
      baseCtx.imageSmoothingEnabled = true;
      baseCtx.drawImage(img, pad, pad);
    }

    workCanvas.width = w;
    workCanvas.height = h;
    workCtx.clearRect(0, 0, w, h);

    if (cfg.chroma !== 0) {
      applyChromaticRGB(workCtx, baseCanvas, w, h, cfg.chroma, cfg.chromaAlpha);
    } else {
      workCtx.drawImage(baseCanvas, 0, 0);
    }

    if (glitchBucket > 0) applyGlitchSlices(workCtx, w, h, glitchBucket, activeSeed);
    applyScanlinesAndVignette(workCtx, baseCanvas, w, h, cfg);

    if (cfg.outline > 0) {
      const outRgb = hexToRgb(cfg.outlineColor);
      workCtx.save();
      workCtx.globalCompositeOperation = 'destination-over';
      workCtx.shadowColor = `rgba(${outRgb.r},${outRgb.g},${outRgb.b},0.9)`;
      workCtx.shadowBlur = cfg.outline * 2;
      workCtx.drawImage(baseCanvas, 0, 0);
      workCtx.restore();
    }

    if (cfg.flash > 0) {
      const alpha = Math.min(1, Math.max(0, cfg.flash / 100));
      workCtx.save();
      workCtx.globalCompositeOperation = 'source-atop';
      workCtx.fillStyle = `rgba(255,255,255,${alpha})`;
      workCtx.fillRect(0, 0, w, h);
      workCtx.restore();
    }

    applyPixelDataShaders(workCtx, w, h, cfg);

    const cx = (costume.rotationCenterX || img.width / 2) + pad;
    const cy = (costume.rotationCenterY || img.height / 2) + pad;
    const skinId = registerBitmapSkinFromCanvas(workCanvas, cx, cy);

    if (skinId !== null && skinId !== undefined) {
      skinCache.set(sig, skinId);
      return skinId;
    }
    return null;
  }

  // Guardado interno sin pasar por el hook para evitar recursión
  let bypassHook = false;
  function rawSetSkin(drawableId, skinId) {
    bypassHook = true;
    try {
      renderer.updateDrawableSkinId(drawableId, skinId);
    } catch (_) {
      if (typeof renderer.setDrawableSkinId === 'function') {
        renderer.setDrawableSkinId(drawableId, skinId);
      }
    } finally {
      bypassHook = false;
    }
  }

  function applySkinToDrawable(target, skinId, costumeIndex = target.currentCostume) {
    const drawable = renderer._allDrawables && renderer._allDrawables[target.drawableID];
    if (!drawable) return;
    drawableToTarget.set(target.drawableID, target.id);
    if (!originalSkins.has(target.id)) {
      originalSkins.set(target.id, drawable._skin ? drawable._skin.id : target.currentCostume);
    }
    let map = targetCostumeSkins.get(target.id);
    if (!map) {
      map = new Map();
      targetCostumeSkins.set(target.id, map);
    }
    map.set(costumeIndex, skinId);

    if (drawable._skin && drawable._skin.id === skinId) return;
    rawSetSkin(target.drawableID, skinId);
  }

  // Intercepta updateDrawableSkinId para que `siguiente disfraz` en `por siempre` NO quite el shader
  if (renderer && typeof renderer.updateDrawableSkinId === 'function') {
    const origUpdate = renderer.updateDrawableSkinId.bind(renderer);
    renderer.updateDrawableSkinId = function (drawableId, skinId, ...rest) {
      if (bypassHook || appliedSkins.has(skinId)) {
        return origUpdate(drawableId, skinId, ...rest);
      }
      const targetId = drawableToTarget.get(drawableId);
      if (targetId && spriteState.has(targetId)) {
        const target = vm.runtime.getTargetById(targetId);
        const map = targetCostumeSkins.get(targetId);
        const lockedSkin = target && map ? map.get(target.currentCostume) : null;
        if (lockedSkin !== undefined && lockedSkin !== null) {
          return origUpdate(drawableId, lockedSkin, ...rest);
        }
      }
      return origUpdate(drawableId, skinId, ...rest);
    };
  }

  function getTargetsSharingSprite(target) {
    if (!vm || !vm.runtime || !target || !target.sprite) return [target];
    return vm.runtime.targets.filter(t => t && t.sprite === target.sprite && t.drawableID !== undefined);
  }

  async function precacheAllCostumes(target, cfg, activeSeed) {
    const costumes = target.sprite && target.sprite.costumes_;
    if (!costumes) return;
    for (let i = 0; i < costumes.length; i++) {
      const skinId = await buildShadedSkinForCostume(target, i, cfg, activeSeed);
      if (skinId !== null && skinId !== undefined) {
        const group = getTargetsSharingSprite(target);
        for (const t of group) {
          drawableToTarget.set(t.drawableID, t.id);
          let map = targetCostumeSkins.get(t.id);
          if (!map) {
            map = new Map();
            targetCostumeSkins.set(t.id, map);
          }
          map.set(i, skinId);
          if (t.currentCostume === i) {
            applySkinToDrawable(t, skinId, i);
          }
        }
      }
    }
  }

  function applyImmediatelyToSpriteGroup(target, cfg, forceRandomGlitch = false) {
    if (!target || !target.sprite) return;
    if (forceRandomGlitch || cfg.glitchSeed === 0) {
      cfg._randSeed = Math.random() * 100000 + (Date.now() % 10000);
    }
    const activeSeed = cfg.glitchSeed === 0 ? cfg._randSeed : cfg.glitchSeed;

    const group = getTargetsSharingSprite(target);
    for (const t of group) {
      spriteState.set(t.id, cfg);
      drawableToTarget.set(t.drawableID, t.id);
    }

    // Genera y bloquea todos los disfraces (empezando por el actual)
    buildShadedSkinForCostume(target, target.currentCostume, cfg, activeSeed)
      .then(skinId => {
        if (skinId !== null && skinId !== undefined) {
          for (const t of group) {
            applySkinToDrawable(t, skinId, t.currentCostume);
          }
        }
        return precacheAllCostumes(target, cfg, activeSeed);
      })
      .catch(() => {});
  }

  // Escáner cada 0.1s como respaldo (por si un clon o drawable nuevo entra sin hook)
  setInterval(() => {
    if (!vm || !vm.runtime || spriteState.size === 0) return;

    for (const [targetId, cfg] of spriteState.entries()) {
      const target = vm.runtime.getTargetById(targetId);
      if (!target) {
        spriteState.delete(targetId);
        targetCostumeSkins.delete(targetId);
        continue;
      }
      drawableToTarget.set(target.drawableID, target.id);
      const drawable = renderer._allDrawables && renderer._allDrawables[target.drawableID];
      const currentSkinId = drawable && drawable._skin ? drawable._skin.id : null;
      const map = targetCostumeSkins.get(targetId);
      const lockedSkin = map ? map.get(target.currentCostume) : null;

      if (lockedSkin !== undefined && lockedSkin !== null && currentSkinId !== lockedSkin) {
        rawSetSkin(target.drawableID, lockedSkin);
      } else if (currentSkinId !== null && !appliedSkins.has(currentSkinId)) {
        const activeSeed = cfg.glitchSeed === 0 ? cfg._randSeed : cfg.glitchSeed;
        buildShadedSkinForCostume(target, target.currentCostume, cfg, activeSeed)
          .then(skinId => {
            if (skinId !== null && skinId !== undefined) {
              applySkinToDrawable(target, skinId, target.currentCostume);
            }
          })
          .catch(() => {});
      }
    }
  }, 100);

  class SpriteSkinShadersProV7Lock {
    getInfo() {
      return {
        id: 'spriteSkinShadersProV6HD',
        name: 'Sprite Shaders v7.2 Lock',
        color1: '#7c3aed',
        color2: '#4c1d95',
        blocks: [
          {
            opcode: 'setShader',
            blockType: Scratch.BlockType.COMMAND,
            text: 'shader [FX] a [VAL] en este sprite',
            arguments: {
              FX: { type: Scratch.ArgumentType.STRING, menu: 'fxMenu', defaultValue: 'chroma' },
              VAL: { type: Scratch.ArgumentType.NUMBER, defaultValue: 4 }
            }
          },
          {
            opcode: 'setGlitchRange',
            blockType: Scratch.BlockType.COMMAND,
            text: 'glitch aleatorio entre [MIN]% y [MAX]% (semilla [SEED])',
            arguments: {
              MIN: { type: Scratch.ArgumentType.NUMBER, defaultValue: 15 },
              MAX: { type: Scratch.ArgumentType.NUMBER, defaultValue: 65 },
              SEED: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 }
            }
          },
          {
            opcode: 'setTintColor',
            blockType: Scratch.BlockType.COMMAND,
            text: 'tinte [HEX] al [PCT]% en este sprite',
            arguments: {
              HEX: { type: Scratch.ArgumentType.STRING, defaultValue: '#ff0055' },
              PCT: { type: Scratch.ArgumentType.NUMBER, defaultValue: 50 }
            }
          },
          {
            opcode: 'setOutlineColor',
            blockType: Scratch.BlockType.COMMAND,
            text: 'color de contorno [HEX] con grosor [PX] px',
            arguments: {
              HEX: { type: Scratch.ArgumentType.STRING, defaultValue: '#00f0ff' },
              PX: { type: Scratch.ArgumentType.NUMBER, defaultValue: 4 }
            }
          },
          {
            opcode: 'clearSprite',
            blockType: Scratch.BlockType.COMMAND,
            text: 'restaurar skin original de este sprite'
          },
          {
            opcode: 'clearCache',
            blockType: Scratch.BlockType.COMMAND,
            text: 'limpiar caché de skins'
          }
        ],
        menus: {
          fxMenu: {
            acceptReporters: true,
            items: [
              { text: 'Aberración cromática (px)', value: 'chroma' },
              { text: 'Mezcla cromática (0-100)', value: 'chromaAlpha' },
              { text: 'Scanlines CRT (0-100)', value: 'scanlines' },
              { text: 'Viñeta (0-100)', value: 'vignette' },
              { text: 'Opacidad / Alfa (0-100)', value: 'opacity' },
              { text: 'Pixelado (bloque px)', value: 'pixelate' },
              { text: 'Contorno / Glow (px)', value: 'outline' },
              { text: 'Flash blanco (%)', value: 'flash' },
              { text: 'Escala de grises (%)', value: 'grayscale' },
              { text: 'Invertir colores (%)', value: 'invert' },
              { text: 'Sepia (%)', value: 'sepia' },
              { text: 'Contraste (100=normal)', value: 'contrast' },
              { text: 'Saturación (100=normal)', value: 'saturate' }
            ]
          }
        }
      };
    }

    setShader(args, util) {
      const target = util.target;
      if (!target) return;
      const cfg = spriteState.get(target.id) || defaultState();
      const fx = String(args.FX);
      const val = Number(args.VAL);
      if (fx in cfg && !Number.isNaN(val)) {
        cfg[fx] = val;
        applyImmediatelyToSpriteGroup(target, cfg, false);
      }
    }

    setGlitchRange(args, util) {
      const target = util.target;
      if (!target) return;
      const cfg = spriteState.get(target.id) || defaultState();
      cfg.glitchMin = Number(args.MIN) || 0;
      cfg.glitchMax = Number(args.MAX) || 0;
      cfg.glitchSeed = Number(args.SEED) || 0;
      applyImmediatelyToSpriteGroup(target, cfg, cfg.glitchSeed === 0);
    }

    setTintColor(args, util) {
      const target = util.target;
      if (!target) return;
      const cfg = spriteState.get(target.id) || defaultState();
      cfg.tint = String(args.HEX || '#ffffff');
      cfg.tintAmount = Number(args.PCT) || 0;
      applyImmediatelyToSpriteGroup(target, cfg, false);
    }

    setOutlineColor(args, util) {
      const target = util.target;
      if (!target) return;
      const cfg = spriteState.get(target.id) || defaultState();
      cfg.outlineColor = String(args.HEX || '#ffffff');
      cfg.outline = Number(args.PX) || 0;
      applyImmediatelyToSpriteGroup(target, cfg, false);
    }

    clearSprite(args, util) {
      const target = util.target;
      if (!target) return;
      const group = getTargetsSharingSprite(target);
      for (const t of group) {
        spriteState.delete(t.id);
        targetCostumeSkins.delete(t.id);
        const orig = originalSkins.get(t.id);
        const drawable = renderer._allDrawables && renderer._allDrawables[t.drawableID];
        if (orig !== undefined && drawable) {
          rawSetSkin(t.drawableID, orig);
        }
      }
    }

    clearCache() {
      skinCache.clear();
      imageCache.clear();
      targetCostumeSkins.clear();
    }
  }

  Scratch.extensions.register(new SpriteSkinShadersProV7Lock());
})(Scratch);