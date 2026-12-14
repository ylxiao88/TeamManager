const sceneKey = 'teammanager-office-sample-scene-v2:' + evolutionSeed;
const savedSofaSeats = Object.values(sofaSeats);

// Store shared actor and prop references once. Active jobs use those same objects as Map and Set keys.
function encodeScene(state) {
  const nodes = [];
  const seen = new Map();
  function encode(value) {
    if (value === Infinity) return ['infinity'];
    if (value === undefined) return ['undefined'];
    if (value === null || typeof value !== 'object') return value;
    const seat = savedSofaSeats.indexOf(value);
    if (seat >= 0) return ['sofa', seat];
    if (Number.isInteger(value.index) && grid[value.index] === value) return ['cell', value.index];
    if (seen.has(value)) return ['ref', seen.get(value)];
    const id = nodes.length;
    seen.set(value, id);
    nodes.push(null);
    if (value instanceof Map) nodes[id] = ['map', [...value].map(([key, entry]) => [encode(key), encode(entry)])];
    else if (value instanceof Set) nodes[id] = ['set', [...value].map(encode)];
    else if (Array.isArray(value)) nodes[id] = ['array', value.map(encode)];
    else nodes[id] = ['object', Object.entries(value).map(([key, entry]) => [key, encode(entry)])];
    return ['ref', id];
  }
  const root = encode(state);
  return JSON.stringify({ root, nodes });
}

function decodeScene({ root, nodes }) {
  const values = nodes.map(([type]) => {
    if (type === 'map') return new Map();
    if (type === 'set') return new Set();
    if (type === 'array') return [];
    return {};
  });
  function decode(value) {
    if (!Array.isArray(value)) return value;
    const [type, index] = value;
    if (type === 'infinity') return Infinity;
    if (type === 'undefined') return undefined;
    if (type === 'sofa') return savedSofaSeats[index];
    if (type === 'cell' && grid[index]) return grid[index];
    if (type === 'ref' && index in values) return values[index];
    throw Error('Invalid scene reference');
  }
  for (const [i, [type, entries]] of nodes.entries()) {
    const value = values[i];
    if (type === 'map') for (const [key, entry] of entries) value.set(decode(key), decode(entry));
    else if (type === 'set') for (const entry of entries) value.add(decode(entry));
    else if (type === 'array') for (const entry of entries) value.push(decode(entry));
    else if (type === 'object') {
      for (const [key, entry] of entries) {
        Object.defineProperty(value, key, { value: decode(entry), configurable: true, writable: true, enumerable: true });
      }
    } else throw Error('Invalid scene object');
  }
  return decode(root);
}

function saveScene() {
  if (!officeScope || !world.office) return;
  const state = { ...world, tags: [], pointer: null, menu: null, furnitureTarget: null, aiming: false };
  try {
    localStorage.setItem(officeStorageKey(sceneKey), encodeScene({ state }));
  } catch {}
}

function restoreScene() {
  try {
    const saved = localStorage.getItem(officeStorageKey(sceneKey));
    if (!saved) return false;
    const { state } = decodeScene(JSON.parse(saved));
    if (!Number.isFinite(state.time) || state.time < 0 || !Array.isArray(state.actors) ||
        (state.player && !state.actors.includes(state.player)) || !state.items.includes(state.chair) ||
        !state.autonomy || !state.office || !state.evolution) return false;
    Object.assign(world, state);
    world.playerAutonomous = state.playerAutonomous === true;
    world.lastPlayerInput = Number.isFinite(state.lastPlayerInput) ? state.lastPlayerInput : state.time;
    world.mess = state.mess ?? newOfficeMess();
    if (!world.items.some(item => item.id === officeBinStart.id)) {
      world.items.push({ ...officeBinStart, origin: officeBinStart, state: 'floor' });
    }
    restoreBowlRound();
    return true;
  } catch {
    return false;
  }
}
