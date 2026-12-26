/** Static grid shared by the terrain worker and the synchronous fallback. */
export interface Grid {
  cols: number;
  rows: number;
  all: number;
  width: number;
  length: number;
}

export function terrain({ cols, rows, all, width, length }: Grid) {
  const spot = new Float32Array(cols * all * 2);
  const index = new Uint32Array((all - 1) * (cols - 1) * 6);
  for (let i = 0; i < cols; i++) {
    const u = (i / (cols - 1)) * 2 - 1;
    spot[2 * i] = (u * (0.45 + 0.55 * u * u) * width) / 2;
  }
  for (let j = 0, k = 0; j < all; j++) {
    const z = (j / rows) * length;
    for (let i = 0; i < cols; i++) {
      const v = j * cols + i;
      spot[v * 2] = spot[2 * i]!;
      spot[v * 2 + 1] = z;
      if (i === cols - 1 || j === all - 1) continue;
      index[k++] = v;
      index[k++] = v + cols;
      index[k++] = v + 1;
      index[k++] = v + 1;
      index[k++] = v + cols;
      index[k++] = v + cols + 1;
    }
  }
  return { spot, index };
}
