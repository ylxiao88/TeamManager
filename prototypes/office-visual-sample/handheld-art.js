// Normalized paw positions in the original front and right-facing sprite frames.
// Each entry gives the left and right paw centers, their height, and the mask radii.
const frontCoffeePaws = {
  'crooked-cat': [.31,.68,.79,.135,.104],
  'blank-duck': [.29,.73,.74,.128,.101],
  'sleepy-frog': [.30,.70,.72,.143,.123],
  'scruffy-bunny': [.24,.52,.82,.10,.077],
  'goofy-dog': [.30,.65,.79,.113,.10],
  'blank-capybara': [.26,.74,.76,.123,.097],
  'clumsy-panda': [.23,.73,.77,.13,.106],
  'snort-pig': [.29,.70,.79,.115,.099],
  'dazed-penguin': [.15,.72,.76,.12,.108],
  'shy-hedgehog': [.28,.70,.79,.115,.094],
  'lazy-seal': [.25,.75,.78,.115,.104],
  'grumpy-owl': [.23,.78,.76,.115,.129],
  'tiny-dinosaur': [.25,.72,.77,.113,.094],
  'awkward-axolotl': [.26,.72,.76,.11,.106],
  'toothy-hamster': [.38,.61,.73,.101,.093],
  'floppy-goat': [.27,.72,.76,.105,.082],
  'one-eyed-dumpling': [.28,.76,.72,.129,.122],
  'three-eyed-fuzz': [.35,.67,.73,.107,.102],
  'squishy-slime': [.23,.80,.77,.102,.090],
  'horned-bean': [.27,.73,.75,.112,.10],
};

const profileCoffeePaws = {
  'crooked-cat': [.43,.73,.79,.119,.094],
  'blank-duck': [.39,.73,.76,.118,.103],
  'awkward-axolotl': [.45,.74,.77,.106,.096],
  'lazy-seal': [.37,.77,.77,.138,.103],
  'toothy-hamster': [.49,.75,.74,.126,.095],
  'three-eyed-fuzz': [.44,.75,.75,.124,.107],
};

const frontCoffeeMouths = {
  'crooked-cat': [.52,.53], 'blank-duck': [.55,.49], 'sleepy-frog': [.50,.53],
  'scruffy-bunny': [.37,.63], 'goofy-dog': [.59,.59], 'blank-capybara': [.49,.45],
  'clumsy-panda': [.54,.50], 'snort-pig': [.46,.59], 'dazed-penguin': [.44,.46],
  'shy-hedgehog': [.49,.57], 'lazy-seal': [.55,.48], 'grumpy-owl': [.53,.53],
  'tiny-dinosaur': [.52,.55], 'awkward-axolotl': [.54,.52], 'toothy-hamster': [.59,.49],
  'floppy-goat': [.54,.59], 'one-eyed-dumpling': [.60,.56], 'three-eyed-fuzz': [.50,.55],
  'squishy-slime': [.54,.58], 'horned-bean': [.55,.55],
};

const profileCoffeeMouths = {
  'crooked-cat': [.73,.53], 'blank-duck': [.80,.56], 'awkward-axolotl': [.77,.52],
  'lazy-seal': [.80,.49], 'toothy-hamster': [.77,.48], 'three-eyed-fuzz': [.75,.56],
};

function prepareHeldFrame(frame, pawMask, mouth, profile = false) {
  const [left, right, height, rx, ry] = pawMask;
  const ink = document.createElement('canvas');
  const width = ink.width = Math.ceil(frame.width * 2.5);
  const rows = ink.height = Math.ceil(frame.height * 2.5);
  const brush = ink.getContext('2d', { willReadFrequently: true });
  brush.drawImage(frame.image, frame.x, frame.y, frame.w, frame.h, 0, 0, width, rows);
  const original = brush.getImageData(0, 0, width, rows);
  const cleaned = brush.getImageData(0, 0, width, rows);
  const center = (left + right) / 2;
  const at = (x,y) => (y * width + x) * 4;
  const tones = [];
  const silhouette = (y, side) => {
    const start = side < 0 ? 0 : width - 1;
    for (let x = start; x >= 0 && x < width; x -= side) {
      if (original.data[at(x,y) + 3] > 210) return x;
    }
    return Math.round(center * width);
  };

  for (const paw of [left, right]) {
    const side = paw < center ? -1 : 1;
    const swatch = at(Math.floor(paw * width), Math.floor(height * rows));
    tones.push(original.data[swatch + 3] > 200
      ? 'rgb(' + original.data.slice(swatch, swatch + 3).join(',') + ')' : frame.coat);
    const start = Math.max(0, Math.floor((paw - rx) * width));
    const stop = Math.min(width, Math.ceil((paw + rx) * width));
    const torsoRow = Math.min(rows - 2, Math.round((height + ry * .98) * rows));
    const torsoEdge = silhouette(torsoRow, side);
    const torsoInk = at(clamp(torsoEdge-side*2, 0, width-1), torsoRow);
    for (let y = Math.floor((height - ry) * rows); y < (height + ry) * rows; y++) {
      const dy = (y / rows - height) / ry;
      const outer = silhouette(y, side);
      const trimmed = outer >= start - 1 && outer <= stop + 1
        ? clamp((outer - torsoEdge) * side, 0, width * .066) * (1 - ease(Math.abs(dy)))
        : 0;
      const contour = outer - side * trimmed;
      for (let x = start; x < stop; x++) {
        const dx = (x / width - paw) / rx;
        const blend = ease((1 - Math.hypot(dx, dy)) / .19);
        const offset = at(x,y);
        if (!blend || cleaned.data[offset + 3] < 45) continue;
        const borrow = at(Math.floor((center + (x / width - paw) * .28) * width), y);
        if (original.data[borrow + 3] < 200) continue;
        const border = (contour - x) * side;
        const edgeInk = trimmed > 1.4 ? ease((2.4 - border) / 2.4) : 0;
        // Borrow the torso brushwork and preserve its inked contour where a paw protruded.
        for (let channel = 0; channel < 3; channel++) {
          const texture=original.data[borrow + channel] * (1 - edgeInk) + original.data[torsoInk + channel] * edgeInk;
          cleaned.data[offset + channel] = original.data[offset + channel] * (1 - blend) +
            texture * blend;
        }
      }
      if (trimmed > 1) {
        const edgeStart = Math.max(0, Math.floor(Math.min(outer, contour) - 3));
        const edgeEnd = Math.min(width - 1, Math.ceil(Math.max(outer, contour) + 3));
        for (let x = edgeStart; x <= edgeEnd; x++) {
          const offset = at(x,y);
          const border = (contour - x) * side;
          cleaned.data[offset + 3] *= ease((border + 1) / 1.7);
        }
      }
    }
  }
  brush.putImageData(cleaned, 0, 0);
  frame.gripBody = { image: ink, w: width, h: rows };
  frame.gripTones = tones;
  frame.gripAnchor = { center, spread:(right-left)/2, mouth, profile };
}
