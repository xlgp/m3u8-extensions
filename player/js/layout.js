import { PLAYER_DRAG_CANCEL } from './player-adapter.js';

// 满屏 √2 栅格布局，基于 gridstack 14。
// 设计要点：
// - 格子的像素宽高比精确为 √2，于是 n×n 格的区块为 √2:1，n×2n 格的区块为 1:√2；
//   n 为正整数即「边长 ×n」倍数阶梯，面积按 n² 变化。
// - 列数/行数在初始化时选定（N/M ≈ W/(√2H)），窗口缩放只改格子的像素尺寸，
//   不触碰任何已有区块的 {x,y,w,h}，大小、横竖方向、倍数均保持不变。
// - float 模式关闭自动压紧与碰撞推挤；新增区块只在空余区域中挑最大的合法矩形落位。
// - 自由缩放由 gridstack 的 se 手柄提供，resizestop 后吸附回合法阶梯。

export const RATIO = Math.SQRT2;
export const ORIENTATION = { LANDSCAPE: 'landscape', PORTRAIT: 'portrait' };

const MIN_COLUMNS = 24;
const MAX_COLUMNS = 72;
const MIN_ROWS = 12;
const MAX_ROWS = 60;
const MIN_AREA_SIZE = {
  [ORIENTATION.LANDSCAPE]: { width: 240, height: 170 },
  [ORIENTATION.PORTRAIT]: { width: 170, height: 240 }
};

// 选一组整数列数/行数，使 cellWidth/cellHeight 尽量逼近 √2。
export function chooseGridSize(viewportWidth, viewportHeight) {
  const w = Math.max(1, viewportWidth);
  const h = Math.max(1, viewportHeight);
  let best = null;
  for (let columns = MIN_COLUMNS; columns <= MAX_COLUMNS; columns++) {
    const rows = Math.round((RATIO * h * columns) / w);
    if (rows < MIN_ROWS || rows > MAX_ROWS) continue;
    const error = Math.abs((w * rows) / (columns * h * RATIO) - 1);
    if (!best || error < best.error) best = { columns, rows, error };
  }
  if (best) return best;
  return {
    columns: MIN_COLUMNS,
    rows: Math.min(MAX_ROWS, Math.max(MIN_ROWS, Math.round((RATIO * h * MIN_COLUMNS) / w))),
    error: 1
  };
}

// 视口内可容纳的最大 √2 格矩形：宽高按比例相互约束，两边最多留白，永不出滚动条。
export function computeCellSize(viewportWidth, viewportHeight, { columns, rows }) {
  const w = Math.max(1, viewportWidth);
  const h = Math.max(1, viewportHeight);
  const width = Math.min(w, (RATIO * h * columns) / rows);
  const height = (width * rows) / (RATIO * columns);
  return {
    width,
    height,
    cellWidth: width / columns,
    cellHeight: height / rows
  };
}

// 合法形状阶梯，按面积从大到小；不传方向时两种方向混合排序。
export function legalShapes(orientation, columns, rows) {
  const shapes = [];
  const add = (kind, limit) => {
    for (let n = limit; n >= 1; n--) {
      shapes.push(kind === ORIENTATION.PORTRAIT
        ? { orientation: kind, n, w: n, h: 2 * n }
        : { orientation: kind, n, w: n, h: n });
    }
  };
  if (orientation === ORIENTATION.PORTRAIT) {
    add(ORIENTATION.PORTRAIT, Math.min(columns, Math.floor(rows / 2)));
  } else if (orientation === ORIENTATION.LANDSCAPE) {
    add(ORIENTATION.LANDSCAPE, Math.min(columns, rows));
  } else {
    add(ORIENTATION.LANDSCAPE, Math.min(columns, rows));
    add(ORIENTATION.PORTRAIT, Math.min(columns, Math.floor(rows / 2)));
    shapes.sort((a, b) => (b.w * b.h - a.w * a.h) || (b.n - a.n));
  }
  return shapes;
}

function intersects(a, b) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

// 生成单个播放区的 DOM（与 gridstack item 分离，便于复用）。
export function createAreaElement(orientation) {
  const wrapper = document.createElement('div');
  wrapper.className = 'vd-wapper';
  wrapper.dataset.state = 'idle';
  wrapper.dataset.form = 'show';
  wrapper.dataset.orientation = orientation;
  wrapper.innerHTML = `
    <div class="player-mount"></div>
    <div class="state-hint"></div>
    <div class="area-toolbar">
      <button class="orientation-btn" type="button" title="切换横竖方向">${orientation === ORIENTATION.PORTRAIT ? '竖' : '横'}</button>
      <button class="clear" type="button" title="删除播放区"></button>
    </div>
    <form action="">
      <input type="text" name="url" placeholder="输入 m3u8 链接" autocomplete="off" />
      <i class="close" title="清空输入"></i>
    </form>
  `;
  return wrapper;
}

// 布局管理器：封装 gridstack 实例与播放区集合。
export class LayoutManager {
  constructor(gridElement, { onLayoutChange } = {}) {
    this.gridElement = gridElement;
    this.onLayoutChange = onLayoutChange || (() => {});
    this.areas = []; // [{ itemEl, wrapper, orientation, n }]

    this.gridSize = chooseGridSize(window.innerWidth, window.innerHeight);
    this.cellSize = computeCellSize(window.innerWidth, window.innerHeight, this.gridSize);
    gridElement.style.width = `${this.cellSize.width}px`;

    this.grid = window.GridStack.init({
      column: this.gridSize.columns,
      minRow: this.gridSize.rows,
      maxRow: this.gridSize.rows,
      cellHeight: this.cellSize.cellHeight,
      margin: 0,
      float: true, // v14 内部迁移为 mode:'float'，不压紧、不推挤已有区块
      animate: true,
      alwaysShowResizeHandle: true,
      resizable: { handles: 'se' },
      // 拖拽外层区块本身，内部输入、播放器控件与操作条不触发拖拽
      draggable: {
        handle: '.grid-stack-item-content',
        appendTo: 'body',
        scroll: false,
        cancel: `input, textarea, button, form, .area-toolbar, ${PLAYER_DRAG_CANCEL}, .ui-resizable-handle`
      }
    }, gridElement);

    this.grid.on('change added removed', () => this.onLayoutChange(this.getLayoutInfo()));
    this.grid.on('resizestop', () => this.snapAll());

    // 容器宽度无论因窗口、DevTools 还是过渡延迟生效，都重新反推行高，保证格比精确为 √2。
    this._sizeObserver = new ResizeObserver(() => this.syncCellHeight());
    this._sizeObserver.observe(gridElement);
    this._onResize = () => this.resize();
    window.addEventListener('resize', this._onResize);
    this.resize();
  }

  getLayoutInfo() {
    return {
      screenCount: this.areas.length,
      viewportWidth: this.cellSize.width,
      viewportHeight: this.cellSize.height,
      totalRenderArea: this.cellSize.width * this.cellSize.height
    };
  }

  // 已占用矩形，以 gridstack 节点坐标为准，可排除目标自身。
  occupied(excludeItemEl = null) {
    return this.areas
      .filter((area) => area.itemEl !== excludeItemEl && area.itemEl.gridstackNode)
      .map((area) => {
        const { x, y, w, h } = area.itemEl.gridstackNode;
        return { x, y, w, h };
      });
  }

  isFree(rect, excludeItemEl) {
    const { columns, rows } = this.gridSize;
    if (rect.x < 0 || rect.y < 0 || rect.x + rect.w > columns || rect.y + rect.h > rows) return false;
    return !this.occupied(excludeItemEl).some((node) => intersects(rect, node));
  }

  // 贴边/贴块越多，剩余碎片越少；同分按 y、x 稳定排序。
  placementScore(rect, nodes) {
    const { columns, rows } = this.gridSize;
    let contacts = 0;
    if (rect.x === 0) contacts++;
    if (rect.y === 0) contacts++;
    if (rect.x + rect.w === columns) contacts++;
    if (rect.y + rect.h === rows) contacts++;
    for (const node of nodes) {
      const overlapX = node.x < rect.x + rect.w && rect.x < node.x + node.w;
      const overlapY = node.y < rect.y + rect.h && rect.y < node.y + node.h;
      if (overlapY && (node.x + node.w === rect.x || rect.x + rect.w === node.x)) contacts++;
      if (overlapX && (node.y + node.h === rect.y || rect.y + rect.h === node.y)) contacts++;
    }
    return contacts * 10000 - (rect.y * columns + rect.x);
  }

  _minimumGridSize(orientation) {
    const minSize = MIN_AREA_SIZE[orientation];
    return {
      minW: Math.ceil(minSize.width / this.cellSize.cellWidth),
      minH: Math.ceil(minSize.height / this.cellSize.cellHeight)
    };
  }

  _meetsMinimumSize(shape) {
    const minSize = MIN_AREA_SIZE[shape.orientation];
    return shape.w * this.cellSize.cellWidth >= minSize.width
      && shape.h * this.cellSize.cellHeight >= minSize.height;
  }

  // 在空余区域中找「尽大」的合法区块；只新增，不改动任何已有区块。
  findPlacement(orientation) {
    const { columns, rows } = this.gridSize;
    const nodes = this.occupied();
    for (const shape of legalShapes(orientation, columns, rows)) {
      const minSize = MIN_AREA_SIZE[shape.orientation];
      if (shape.w * this.cellSize.cellWidth < minSize.width
        || shape.h * this.cellSize.cellHeight < minSize.height) continue;

      let best = null;
      for (let y = 0; y + shape.h <= rows; y++) {
        for (let x = 0; x + shape.w <= columns; x++) {
          const rect = { x, y, w: shape.w, h: shape.h };
          if (nodes.some((node) => intersects(rect, node))) continue;
          const score = this.placementScore(rect, nodes);
          if (!best || score > best.score) best = { ...rect, ...shape, score };
        }
      }
      if (best) return best;
    }
    return null;
  }

  isFull() {
    return this.findPlacement() === null;
  }

  addArea(orientation) {
    const placement = this.findPlacement(orientation);
    if (!placement) return null;

    const wrapper = createAreaElement(placement.orientation);
    const itemEl = document.createElement('div');
    itemEl.className = 'grid-stack-item';
    const content = document.createElement('div');
    content.className = 'grid-stack-item-content';
    content.appendChild(wrapper);
    itemEl.appendChild(content);
    // 先写好坐标再注册，避免 gridstack 以 (0,0,1,1) 初始落位时挤动已有区块
    itemEl.setAttribute('gs-x', String(placement.x));
    itemEl.setAttribute('gs-y', String(placement.y));
    itemEl.setAttribute('gs-w', String(placement.w));
    itemEl.setAttribute('gs-h', String(placement.h));
    const minimum = this._minimumGridSize(placement.orientation);
    itemEl.setAttribute('gs-min-w', String(minimum.minW));
    itemEl.setAttribute('gs-min-h', String(minimum.minH));
    this.gridElement.appendChild(itemEl);

    const area = { itemEl, wrapper, orientation: placement.orientation, n: placement.n };
    this.areas.push(area);
    this.grid.makeWidget(itemEl);
    this.grid.update(itemEl, minimum);
    this.onLayoutChange(this.getLayoutInfo());
    return area;
  }

  removeArea(itemEl) {
    const index = this.areas.findIndex((area) => area.itemEl === itemEl);
    if (index < 0) return null;
    const [area] = this.areas.splice(index, 1);
    this.grid.removeWidget(itemEl);
    this.onLayoutChange(this.getLayoutInfo());
    return area;
  }

  _syncShape(area, shape) {
    area.orientation = shape.orientation;
    area.n = shape.n;
    area.wrapper.dataset.orientation = shape.orientation;
    const btn = area.wrapper.querySelector('.orientation-btn');
    if (btn) btn.textContent = shape.orientation === ORIENTATION.PORTRAIT ? '竖' : '横';
  }

  // 在指定方向的阶梯上从 startN 往下找第一个不越界、不撞邻块的形状。
  fitShape(area, orientation, startN) {
    const node = area.itemEl.gridstackNode;
    if (!node) return null;
    for (const shape of legalShapes(orientation, this.gridSize.columns, this.gridSize.rows)) {
      if (shape.n > startN) continue;
      if (!this._meetsMinimumSize(shape)) continue;
      if (this.isFree({ x: node.x, y: node.y, w: shape.w, h: shape.h }, area.itemEl)) return shape;
    }
    return null;
  }

  // 把自由缩放得到的 w/h 投影到最近的合法阶梯（横 n,n / 竖 n,2n）。
  nearestShape(w, h) {
    const { columns, rows } = this.gridSize;
    const landscape = Math.min(columns, rows);
    const portrait = Math.min(columns, Math.floor(rows / 2));
    const lw = Math.max(1, Math.min(landscape, Math.round((w + h) / 2)));
    const pw = Math.max(1, Math.min(portrait, Math.round((w + 2 * h) / 5)));
    const dl = (w - lw) ** 2 + (h - lw) ** 2;
    const dp = (w - pw) ** 2 + (h - 2 * pw) ** 2;
    return dl <= dp
      ? { orientation: ORIENTATION.LANDSCAPE, n: lw }
      : { orientation: ORIENTATION.PORTRAIT, n: pw };
  }

  // resizestop 后吸附：优先最近档，放不下就缩档或换方向，最后回滚到本块原档。
  snapAll() {
    for (const area of this.areas) {
      const node = area.itemEl.gridstackNode;
      if (!node) continue;
      const near = this.nearestShape(node.w, node.h);
      const other = near.orientation === ORIENTATION.LANDSCAPE ? ORIENTATION.PORTRAIT : ORIENTATION.LANDSCAPE;
      const shape = this.fitShape(area, near.orientation, near.n)
        || this.fitShape(area, other, near.n)
        || this.fitShape(area, area.orientation, area.n);
      if (!shape) continue;
      const minimum = this._minimumGridSize(shape.orientation);
      if (shape.w !== node.w || shape.h !== node.h) {
        this.grid.update(area.itemEl, { w: shape.w, h: shape.h, ...minimum });
      } else {
        this.grid.update(area.itemEl, minimum);
      }
      this._syncShape(area, shape);
    }
    this.onLayoutChange(this.getLayoutInfo());
  }

  // 像素宽高互换后的目标合法形状：横屏 n×n 旋成竖屏 m×2m（m≈n/√2），
  // 竖屏 n×2n 旋成横屏 m×m（m≈n√2），视觉尺寸基本不变。
  _swappedShape(area, orientation) {
    const node = area.itemEl.gridstackNode;
    if (!node) return null;
    const n = orientation === ORIENTATION.PORTRAIT
      ? Math.round(node.w / RATIO)
      : Math.round(node.w * RATIO);
    if (n < 1) return null;
    const shape = orientation === ORIENTATION.PORTRAIT
      ? { orientation, n, w: n, h: 2 * n }
      : { orientation, n, w: n, h: n };
    if (!this._meetsMinimumSize(shape)) return null;
    return shape;
  }

  // 手动切换横竖方向：空余空间足够时优先互换宽高（旋转区块）；
  // 否则退回同倍数换形状（只改高度），再放不下就降档，绝不推挤其他区块。
  toggleOrientation(itemEl) {
    const area = this.areas.find((item) => item.itemEl === itemEl);
    if (!area) return false;
    const node = area.itemEl.gridstackNode;
    if (!node) return false;
    const next = area.orientation === ORIENTATION.PORTRAIT
      ? ORIENTATION.LANDSCAPE
      : ORIENTATION.PORTRAIT;
    const swapped = this._swappedShape(area, next);
    const shape = (swapped
      && this.isFree({ x: node.x, y: node.y, w: swapped.w, h: swapped.h }, itemEl)
      ? swapped
      : this.fitShape(area, next, area.n));
    if (!shape) return false;
    this.grid.update(itemEl, {
      w: shape.w,
      h: shape.h,
      ...this._minimumGridSize(shape.orientation)
    });
    this._syncShape(area, shape);
    this.onLayoutChange(this.getLayoutInfo());
    return true;
  }

  // 行高由容器实际渲染宽度反推，避免 clientWidth 取整破坏 √2 格比。
  syncCellHeight() {
    const width = this.gridElement.clientWidth;
    if (!width) return;
    const cellHeight = width / (this.gridSize.columns * RATIO);
    this.cellSize = {
      width,
      height: cellHeight * this.gridSize.rows,
      cellWidth: cellHeight * RATIO,
      cellHeight
    };
    this.grid.cellHeight(cellHeight);
  }

  // 窗口缩放只改变格子像素尺寸，所有区块的格坐标、倍数与方向保持不变。
  resize() {
    const size = computeCellSize(window.innerWidth, window.innerHeight, this.gridSize);
    this.gridElement.style.width = `${size.width}px`;
    this.syncCellHeight();
    this.onLayoutChange(this.getLayoutInfo());
  }
}
