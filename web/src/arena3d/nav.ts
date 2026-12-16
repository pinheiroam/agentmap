import * as THREE from 'three';

/** Um círculo de colisão no chão (obstáculos são uniões de círculos). */
export interface Circle {
  x: number;
  z: number;
  r: number;
}

const SQRT2 = Math.SQRT2;
const DIRS: [number, number, number][] = [
  [1, 0, 1],
  [-1, 0, 1],
  [0, 1, 1],
  [0, -1, 1],
  [1, 1, SQRT2],
  [1, -1, SQRT2],
  [-1, 1, SQRT2],
  [-1, -1, SQRT2],
];

/**
 * Grade de navegação do chão da arena: A* em 8 direções sobre células livres,
 * com o caminho "puxado" por linha de visada para não andar em zigue-zague.
 * Cada tamanho de corpo tem a sua grade (os obstáculos são inflados pelo raio).
 */
export class NavGrid {
  readonly cell: number;
  readonly minX: number;
  readonly minZ: number;
  readonly w: number;
  readonly h: number;
  private blocked: Uint8Array;
  private g: Float32Array;
  private f: Float32Array;
  private from: Int32Array;
  private stamp: Uint32Array;
  private closed: Uint32Array;
  private run = 0;

  constructor(minX: number, maxX: number, minZ: number, maxZ: number, cell = 0.5) {
    this.cell = cell;
    this.minX = minX;
    this.minZ = minZ;
    this.w = Math.ceil((maxX - minX) / cell);
    this.h = Math.ceil((maxZ - minZ) / cell);
    const n = this.w * this.h;
    this.blocked = new Uint8Array(n);
    this.g = new Float32Array(n);
    this.f = new Float32Array(n);
    this.from = new Int32Array(n);
    this.stamp = new Uint32Array(n);
    this.closed = new Uint32Array(n);
  }

  rebuild(circles: Circle[], inflate: number, inside?: (x: number, z: number) => boolean) {
    this.blocked.fill(0);
    for (let j = 0; j < this.h; j++) {
      for (let i = 0; i < this.w; i++) {
        const x = this.minX + (i + 0.5) * this.cell;
        const z = this.minZ + (j + 0.5) * this.cell;
        let b = inside ? !inside(x, z) : false;
        for (let k = 0; !b && k < circles.length; k++) {
          const c = circles[k];
          const rr = c.r + inflate;
          const dx = x - c.x;
          const dz = z - c.z;
          if (dx * dx + dz * dz < rr * rr) b = true;
        }
        // a borda da grade é parede
        if (i === 0 || j === 0 || i === this.w - 1 || j === this.h - 1) b = true;
        this.blocked[j * this.w + i] = b ? 1 : 0;
      }
    }
  }

  private idx(x: number, z: number) {
    const i = Math.floor((x - this.minX) / this.cell);
    const j = Math.floor((z - this.minZ) / this.cell);
    if (i < 0 || j < 0 || i >= this.w || j >= this.h) return -1;
    return j * this.w + i;
  }

  free(x: number, z: number) {
    const k = this.idx(x, z);
    return k >= 0 && !this.blocked[k];
  }

  /** Célula livre mais próxima (busca em anéis). */
  nearestFree(p: THREE.Vector3) {
    if (this.free(p.x, p.z)) return p.clone();
    for (let ring = 1; ring < 24; ring++) {
      let best: THREE.Vector3 | null = null;
      let bestD = Infinity;
      for (let a = 0; a < ring * 8; a++) {
        const ang = (a / (ring * 8)) * Math.PI * 2;
        const x = p.x + Math.cos(ang) * ring * this.cell;
        const z = p.z + Math.sin(ang) * ring * this.cell;
        if (!this.free(x, z)) continue;
        const d = (x - p.x) ** 2 + (z - p.z) ** 2;
        if (d < bestD) {
          bestD = d;
          best = new THREE.Vector3(x, 0, z);
        }
      }
      if (best) return best;
    }
    return p.clone();
  }

  /** Linha reta de A a B sem atravessar célula bloqueada. */
  los(ax: number, az: number, bx: number, bz: number) {
    const d = Math.hypot(bx - ax, bz - az);
    const steps = Math.ceil(d / (this.cell * 0.4));
    for (let s = 1; s < steps; s++) {
      const t = s / steps;
      if (!this.free(ax + (bx - ax) * t, az + (bz - az) * t)) return false;
    }
    return true;
  }

  /** Caminho de A até B (sem o ponto inicial). Vazio se não houver rota. */
  path(a: THREE.Vector3, b: THREE.Vector3): THREE.Vector3[] {
    const goal = this.nearestFree(b);
    if (this.los(a.x, a.z, goal.x, goal.z)) return [goal];
    const start = this.idx(a.x, a.z);
    const end = this.idx(goal.x, goal.z);
    if (start < 0 || end < 0) return [goal];
    const run = ++this.run;
    const { w, g, f, from, stamp, closed, blocked } = this;
    const ex = end % w;
    const ey = (end / w) | 0;
    const heur = (k: number) => {
      const dx = Math.abs((k % w) - ex);
      const dy = Math.abs(((k / w) | 0) - ey);
      return dx + dy + (SQRT2 - 2) * Math.min(dx, dy);
    };
    const heap = new MinHeap(f);
    stamp[start] = run;
    g[start] = 0;
    f[start] = heur(start);
    from[start] = -1;
    heap.push(start);
    let found = false;
    let expanded = 0;
    while (heap.size) {
      const cur = heap.pop();
      if (closed[cur] === run) continue;
      closed[cur] = run;
      if (cur === end) {
        found = true;
        break;
      }
      if (++expanded > 6000) break;
      const cx = cur % w;
      const cy = (cur / w) | 0;
      for (const [dx, dy, cost] of DIRS) {
        const nx = cx + dx;
        const ny = cy + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= this.h) continue;
        const nk = ny * w + nx;
        if (blocked[nk] && nk !== end) continue;
        // não corta quina de obstáculo na diagonal
        if (dx && dy && (blocked[cy * w + nx] || blocked[ny * w + cx])) continue;
        if (closed[nk] === run) continue;
        const ng = g[cur] + cost;
        if (stamp[nk] === run && ng >= g[nk]) continue;
        stamp[nk] = run;
        g[nk] = ng;
        f[nk] = ng + heur(nk);
        from[nk] = cur;
        heap.push(nk);
      }
    }
    if (!found) return [];
    const cells: THREE.Vector3[] = [];
    for (let k = end; k !== -1 && k !== start; k = from[k]) {
      cells.push(new THREE.Vector3(this.minX + ((k % w) + 0.5) * this.cell, 0, this.minZ + (((k / w) | 0) + 0.5) * this.cell));
    }
    cells.reverse();
    cells[cells.length - 1] = goal;
    // puxa o barbante: pula pontos intermediários sempre que há linha de visada
    const out: THREE.Vector3[] = [];
    let anchor = a;
    let i = 0;
    while (i < cells.length) {
      let j = cells.length - 1;
      while (j > i && !this.los(anchor.x, anchor.z, cells[j].x, cells[j].z)) j--;
      out.push(cells[j]);
      anchor = cells[j];
      i = j + 1;
    }
    return out;
  }
}

class MinHeap {
  private items: number[] = [];
  private key: Float32Array;
  constructor(key: Float32Array) {
    this.key = key;
  }
  get size() {
    return this.items.length;
  }
  push(v: number) {
    const a = this.items;
    a.push(v);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.key[a[p]] <= this.key[a[i]]) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop() {
    const a = this.items;
    const top = a[0];
    const last = a.pop()!;
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && this.key[a[l]] < this.key[a[m]]) m = l;
        if (r < a.length && this.key[a[r]] < this.key[a[m]]) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        i = m;
      }
    }
    return top;
  }
}
