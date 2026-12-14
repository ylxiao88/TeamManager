const tile = 16;
const cellsAcross = Math.floor((WALK.right - WALK.left) / tile) + 1;
const cellsDown = Math.floor((WALK.bottom - WALK.top) / tile) + 1;
const directions = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]];

function distance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function canStand(x, y, radius = 10) {
  if (x < WALK.left + radius || x > WALK.right - radius || y < WALK.top + radius || y > WALK.bottom - radius) return false;
  return furniture.every(({ bounds: [left, top, width, height] }) => {
    const nearX = Math.max(left, Math.min(x, left + width));
    const nearY = Math.max(top, Math.min(y, top + height));
    return Math.hypot(x - nearX, y - nearY) >= radius;
  });
}

function clearPath(a, b) {
  const steps = Math.ceil(distance(a, b) / 5);
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    if (!canStand(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t)) return false;
  }
  return true;
}

const grid = Array.from({ length: cellsAcross * cellsDown }, (_, index) => {
  const col = index % cellsAcross;
  const row = Math.floor(index / cellsAcross);
  return { x: WALK.left + col * tile, y: WALK.top + row * tile, col, row, index };
});
for (const cell of grid) cell.open = canStand(cell.x, cell.y);
for (const cell of grid) {
  if (!cell.open) continue;
  cell.neighbors = [];
  for (const [dx, dy] of directions) {
    const col = cell.col + dx;
    const row = cell.row + dy;
    if (col < 0 || row < 0 || col >= cellsAcross || row >= cellsDown) continue;
    const neighbor = grid[row * cellsAcross + col];
    if (neighbor.open && clearPath(cell, neighbor)) cell.neighbors.push(neighbor);
  }
}

function nearestCell(point, eligible) {
  let best = null;
  let gap = Infinity;
  for (const cell of grid) {
    if (!cell.open) continue;
    const d = distance(cell, point);
    if (d < gap && eligible(cell)) { best = cell; gap = d; }
  }
  return best;
}

function routeTo(start, goal) {
  if (canStand(goal.x, goal.y) && clearPath(start, goal)) return [goal];
  const first = nearestCell(start, (cell) => clearPath(start, cell));
  const last = nearestCell(goal, () => true);
  if (!first || !last) return [];
  const queue = [first];
  const from = new Int32Array(grid.length).fill(-1);
  from[first.index] = first.index;
  for (let i = 0; i < queue.length && from[last.index] === -1; i++) {
    const cell = queue[i];
    for (const next of cell.neighbors) {
      if (from[next.index] !== -1) continue;
      from[next.index] = cell.index;
      queue.push(next);
    }
  }
  if (from[last.index] === -1) return [];
  const steps = [];
  if (canStand(goal.x, goal.y) && clearPath(last, goal)) steps.push(goal);
  for (let index = last.index; ; index = from[index]) {
    steps.push(grid[index]);
    if (index === first.index) break;
  }
  steps.reverse();
  const compact = [];
  let position = start;
  for (let i = 0; i < steps.length;) {
    let farthest = steps.length - 1;
    while (farthest > i && !clearPath(position, steps[farthest])) farthest--;
    compact.push(steps[farthest]);
    position = steps[farthest];
    i = farthest + 1;
  }
  return compact;
}
