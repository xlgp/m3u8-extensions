// 满屏多屏栅格布局，基于 gridstack 14。
// 设计要点：
// - 固定列数 + 固定行数，cellHeight 随视口实时计算，永远铺满且不出滚动条；
// - 每个播放区按 16:9（横屏）或 9:16（竖屏）的目标像素比例换算成格栅 w/h；
// - 增删、横竖屏切换、拖拽、窗口缩放后统一 reflow，保证全部在视口内可见。

export const GRID_COLUMNS = 24;
export const GRID_ROWS = 12;
export const TOOLBAR_HEIGHT = 40;
export const ORIENTATION = { LANDSCAPE: 'landscape', PORTRAIT: 'portrait' };

// 目标宽高比（像素）：内容 <video> 用 object-fit:contain，容器只需贴近该比例。
export function targetRatio(orientation) {
  return orientation === ORIENTATION.PORTRAIT ? 9 / 16 : 16 / 9;
}

// 视口内单格尺寸：列宽由容器宽度决定，行高由可用高度决定，不强求正方形，
// 这样才能把「行数×行高」正好填满视口，避免下方留白或溢出。
export function computeCellSize(viewportWidth, viewportHeight) {
  const width = Math.max(1, viewportWidth);
  const height = Math.max(1, viewportHeight - TOOLBAR_HEIGHT);
  return {
    cellWidth: width / GRID_COLUMNS,
    cellHeight: height / GRID_ROWS,
    areaWidth: width,
    areaHeight: height
  };
}

// 按目标像素比例把「可用列数×可用行数」分配给一组播放区，返回格栅尺寸数组。
// 策略：优先按竖屏占高、横屏占宽排布，缩小到刚好放得下所有块（不溢出、不滚动）。
// 输入 items: [{ orientation }]，返回 [{ w, h }]，w/h 为格栅单位。
export function computeWeights(items, columns = GRID_COLUMNS, rows = GRID_ROWS) {
  if (!items.length) return [];
  const ratios = items.map((item) => targetRatio(item.orientation));
  // 二分逼近一个「面积系数」：每块面积 = a² * r，宽 = a*r，高 = a。
  // 超出行/列上限时按同一比例同步缩小 w 与 h，保持横竖屏比例不失真。
  let lo = 0.05;
  let hi = columns * rows;
  let best = null;

  for (let iter = 0; iter < 40; iter++) {
    const area = (lo + hi) / 2;
    const sizes = ratios.map((r) => {
      const a = Math.sqrt(area / r);
      let w = a * r;
      let h = a;
      const scale = Math.min(1, columns / w, rows / h);
      w *= scale;
      h *= scale;
      return {
        w: Math.max(1, Math.min(columns, Math.round(w))),
        h: Math.max(1, Math.min(rows, Math.round(h)))
      };
    });
    const usedRows = packRows(sizes, columns);
    if (usedRows <= rows) {
      best = sizes;
      lo = area;
    } else {
      hi = area;
    }
  }
  return best || ratios.map(() => ({ w: 1, h: 1 }));
}

// 按行顺序装箱（First Fit），返回占用行数，用于评估是否会溢出视口。
export function packRows(sizes, columns) {
  let usedRows = 0;
  let rowX = 0;
  let rowH = 0;
  for (const { w, h } of sizes) {
    if (rowX + w > columns) {
      usedRows += rowH;
      rowX = 0;
      rowH = 0;
    }
    rowX += w;
    rowH = Math.max(rowH, h);
  }
  return usedRows + rowH;
}

// 把装箱结果转换成 gridstack 的 {x,y,w,h} 坐标。
export function assignPositions(sizes, columns = GRID_COLUMNS) {
  let x = 0;
  let y = 0;
  let rowH = 0;
  return sizes.map(({ w, h }) => {
    if (x + w > columns) {
      x = 0;
      y += rowH;
      rowH = 0;
    }
    const pos = { x, y, w, h };
    x += w;
    rowH = Math.max(rowH, h);
    return pos;
  });
}

// 生成单个播放区的 DOM（与 gridstack item 分离，便于复用）。
export function createAreaElement(orientation) {
  const wrapper = document.createElement('div');
  wrapper.className = 'vd-wapper';
  wrapper.dataset.state = 'idle';
  wrapper.dataset.form = 'show';
  wrapper.dataset.orientation = orientation;
  wrapper.innerHTML = `
    <div class="dplayer-mount"></div>
    <div class="state-hint"></div>
    <div class="area-toolbar">
      <button class="orientation-btn" type="button" title="切换横竖屏">横</button>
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
    this.areas = []; // [{ itemEl, wrapper, orientation }]

    this.grid = window.GridStack.init({
      column: GRID_COLUMNS,
      minRow: GRID_ROWS, // 固定铺满 12 行，即使内容不足也不会在底部留白
      cellHeight: computeCellSize(window.innerWidth, window.innerHeight).cellHeight,
      margin: 0,
      float: false,
      animate: true,
      disableResize: true, // 比例由横竖屏切换统一控制，避免拖拽出非标准比例
      draggable: { handle: '.area-toolbar', appendTo: 'body', scroll: true }
    }, gridElement);

    // 拖拽后整体重排，并通知上层更新内存配额
    this.grid.on('dragstop change added removed', () => this.onLayoutChange(this.getLayoutInfo()));

    this._onResize = () => this.resize();
    window.addEventListener('resize', this._onResize);
    this.resize();
  }

  getLayoutInfo() {
    const { areaWidth, areaHeight } = computeCellSize(window.innerWidth, window.innerHeight);
    return {
      screenCount: this.areas.length,
      viewportWidth: areaWidth,
      viewportHeight: areaHeight,
      totalRenderArea: areaWidth * areaHeight
    };
  }

  addArea(orientation = ORIENTATION.LANDSCAPE) {
    const wrapper = createAreaElement(orientation);
    const itemEl = document.createElement('div');
    itemEl.className = 'grid-stack-item';
    const content = document.createElement('div');
    content.className = 'grid-stack-item-content';
    content.appendChild(wrapper);
    itemEl.appendChild(content);
    this.gridElement.appendChild(itemEl);

    const area = { itemEl, wrapper, orientation };
    this.areas.push(area);
    this.grid.makeWidget(itemEl);
    this.reflow();
    this.onLayoutChange(this.getLayoutInfo());
    return area;
  }

  removeArea(itemEl) {
    const index = this.areas.findIndex((area) => area.itemEl === itemEl);
    if (index < 0) return null;
    const [area] = this.areas.splice(index, 1);
    this.grid.removeWidget(itemEl);
    this.reflow();
    this.onLayoutChange(this.getLayoutInfo());
    return area;
  }

  setOrientation(itemEl, orientation) {
    const area = this.areas.find((item) => item.itemEl === itemEl);
    if (!area || area.orientation === orientation) return false;
    area.orientation = orientation;
    area.wrapper.dataset.orientation = orientation;
    const btn = area.wrapper.querySelector('.orientation-btn');
    if (btn) btn.textContent = orientation === ORIENTATION.PORTRAIT ? '竖' : '横';
    this.reflow();
    return true;
  }

  toggleOrientation(itemEl) {
    const area = this.areas.find((item) => item.itemEl === itemEl);
    if (!area) return null;
    const next = area.orientation === ORIENTATION.PORTRAIT
      ? ORIENTATION.LANDSCAPE
      : ORIENTATION.PORTRAIT;
    this.setOrientation(itemEl, next);
    return next;
  }

  // 按当前播放区比例重新计算格栅尺寸与位置，确保满屏且不溢出。
  reflow() {
    if (!this.areas.length) return;
    const sizes = computeWeights(this.areas);
    const positions = assignPositions(sizes);
    this.grid.batchUpdate(true);
    this.areas.forEach((area, index) => {
      this.grid.update(area.itemEl, positions[index]);
    });
    this.grid.batchUpdate(false);
  }

  resize() {
    const { cellHeight } = computeCellSize(window.innerWidth, window.innerHeight);
    this.grid.cellHeight(cellHeight);
    this.reflow();
  }
}
