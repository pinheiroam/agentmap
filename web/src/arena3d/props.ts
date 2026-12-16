import * as THREE from 'three';
import { CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { Circle } from './nav.ts';
import type { BiomeId } from './realms.ts';

/**
 * Peças do campo de batalha isométrico: piso de lajotas, obstáculos (que o boss
 * destrói ao investir e que voltam a se erguer), marco da fogueira, pedra de
 * aprovação, barraca e o saque que cai quando o boss morre.
 */

const std = (color: number, extra: THREE.MeshStandardMaterialParameters = {}) =>
  new THREE.MeshStandardMaterial({ color, flatShading: true, roughness: 0.9, ...extra });
const glowMat = (color: number) => new THREE.MeshBasicMaterial({ color, toneMapped: false });

function add(g: THREE.Object3D, geo: THREE.BufferGeometry, mat: THREE.Material, x: number, y: number, z: number, rx = 0, ry = 0, rz = 0) {
  const m = new THREE.Mesh(geo, mat);
  m.position.set(x, y, z);
  m.rotation.set(rx, ry, rz);
  m.castShadow = true;
  m.receiveShadow = true;
  g.add(m);
  return m;
}

// ---------------- piso ----------------

/** Textura de lajotas irregulares (tons de cinza; a cor do bioma multiplica). */
export function flagstoneTexture(r: () => number) {
  const size = 512;
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#5a5a5a';
  ctx.fillRect(0, 0, size, size);
  const rows = 8;
  const rh = size / rows;
  for (let y = 0; y < rows; y++) {
    let x = -r() * rh;
    while (x < size) {
      const w = rh * (0.8 + r() * 0.9);
      const v = 170 + Math.floor(r() * 60);
      ctx.fillStyle = `rgb(${v},${v},${v})`;
      const pad = 3;
      ctx.beginPath();
      ctx.roundRect(x + pad, y * rh + pad, w - pad * 2, rh - pad * 2, 6);
      ctx.fill();
      // rachaduras
      if (r() < 0.35) {
        ctx.strokeStyle = 'rgba(60,60,60,0.55)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        let cx = x + w * r();
        let cy = y * rh + pad;
        ctx.moveTo(cx, cy);
        for (let k = 0; k < 4; k++) {
          cx += (r() - 0.5) * 22;
          cy += rh / 4;
          ctx.lineTo(cx, cy);
        }
        ctx.stroke();
      }
      // manchas
      for (let k = 0; k < 6; k++) {
        ctx.fillStyle = `rgba(0,0,0,${0.04 + r() * 0.06})`;
        ctx.beginPath();
        ctx.arc(x + r() * w, y * rh + r() * rh, 3 + r() * 10, 0, Math.PI * 2);
        ctx.fill();
      }
      x += w;
    }
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = 8;
  return tex;
}

// ---------------- obstáculos ----------------

type Kind = 'pillar' | 'boulder' | 'wall' | 'spire' | 'stump' | 'crate';

const STYLE: Record<BiomeId, { stone: number; accent: number; glow?: number; kinds: Kind[] }> = {
  forest: { stone: 0x8a9384, accent: 0x4f8a3a, kinds: ['boulder', 'stump', 'pillar', 'wall'] },
  dungeon: { stone: 0x5e566e, accent: 0x7a5a3a, glow: 0xffa046, kinds: ['pillar', 'wall', 'crate', 'pillar'] },
  desert: { stone: 0xd2a466, accent: 0x9a6a3a, kinds: ['pillar', 'wall', 'boulder', 'spire'] },
  ice: { stone: 0xd8ecf8, accent: 0x9fd8ff, kinds: ['spire', 'boulder', 'pillar'] },
  volcano: { stone: 0x2e1e1e, accent: 0x4a2c24, glow: 0xff5a1a, kinds: ['spire', 'boulder', 'pillar'] },
  astral: { stone: 0x4a3f8a, accent: 0x2a2350, glow: 0x7af0ff, kinds: ['pillar', 'spire', 'boulder'] },
};

export interface Obstacle {
  mesh: THREE.Group;
  circles: Circle[];
  /** Centro e raio aproximado (para a investida do boss e o minimapa). */
  x: number;
  z: number;
  r: number;
  alive: boolean;
  respawnAt: number;
  color: number;
}

export function makeObstacle(biome: BiomeId, x: number, z: number, r: () => number): Obstacle {
  const st = STYLE[biome];
  const kind = st.kinds[Math.floor(r() * st.kinds.length)];
  const g = new THREE.Group();
  g.position.set(x, 0, z);
  const rot = r() * Math.PI * 2;
  g.rotation.y = rot;
  const stone = std(st.stone);
  const accent = std(st.accent);
  let circles: Circle[] = [];
  let rad = 0.7;

  switch (kind) {
    case 'pillar': {
      // coluna quebrada sobre uma base, com o topo lascado e pedaços caídos
      const h = 1.8 + r() * 1.8;
      add(g, new THREE.BoxGeometry(1.3, 0.35, 1.3), stone, 0, 0.17, 0);
      add(g, new THREE.CylinderGeometry(0.42, 0.5, h, 8), stone, 0, 0.35 + h / 2, 0);
      add(g, new THREE.CylinderGeometry(0.2, 0.44, 0.45, 8), stone, 0.06, 0.35 + h + 0.15, 0, 0.25, 0, 0.3);
      add(g, new THREE.DodecahedronGeometry(0.25, 0), stone, 0.9, 0.15, 0.4, r(), r(), r());
      if (st.glow) {
        const rune = add(g, new THREE.BoxGeometry(0.08, 0.5, 0.02), glowMat(st.glow), 0, 0.35 + h * 0.55, 0.47);
        rune.castShadow = false;
      }
      if (biome === 'forest') add(g, new THREE.CylinderGeometry(0.52, 0.52, 0.5, 8, 1, true), std(st.accent, { side: THREE.DoubleSide }), 0, 0.7, 0);
      rad = 0.72;
      circles = [{ x, z, r: rad }];
      break;
    }
    case 'boulder': {
      const s = 0.7 + r() * 0.5;
      const b = add(g, new THREE.DodecahedronGeometry(s, 0), stone, 0, s * 0.5, 0, r(), r(), r());
      b.scale.y = 0.75;
      add(g, new THREE.DodecahedronGeometry(s * 0.5, 0), stone, s * 0.8, s * 0.25, s * 0.3, r(), r(), r());
      if (biome === 'forest') add(g, new THREE.SphereGeometry(s * 0.55, 6, 4, 0, Math.PI * 2, 0, Math.PI / 2), accent, -0.1, s * 0.85, 0);
      if (biome === 'ice') add(g, new THREE.SphereGeometry(s * 0.7, 7, 4, 0, Math.PI * 2, 0, Math.PI / 2), std(0xffffff), 0, s * 0.8, 0);
      if (st.glow && biome === 'volcano') add(g, new THREE.OctahedronGeometry(s * 0.35, 0), glowMat(st.glow), 0, s * 0.55, s * 0.55);
      rad = s * 1.05;
      circles = [{ x, z, r: rad }];
      break;
    }
    case 'wall': {
      // trecho de muro em ruínas
      const len = 2.4 + r() * 1.4;
      const n = Math.round(len / 0.6);
      for (let i = 0; i < n; i++) {
        const h = 0.6 + r() * 1.3 * Math.sin((Math.PI * (i + 0.5)) / n) + 0.3;
        add(g, new THREE.BoxGeometry(0.58, h, 0.7), i % 2 ? stone : std(st.stone - 0x0a0a0a), -len / 2 + (i + 0.5) * (len / n), h / 2, (r() - 0.5) * 0.1);
      }
      if (biome === 'forest' || biome === 'dungeon') add(g, new THREE.BoxGeometry(len * 0.5, 0.12, 0.74), accent, len * 0.1, 0.9, 0);
      // círculos ao longo do muro (em coordenadas do mundo)
      const ax = Math.cos(rot);
      const az = -Math.sin(rot);
      for (let t = -len / 2 + 0.35; t <= len / 2 - 0.3; t += 0.6) circles.push({ x: x + ax * t, z: z + az * t, r: 0.5 });
      rad = len / 2;
      break;
    }
    case 'spire': {
      // agulha (cristal, obsidiana ou obelisco)
      const h = 2.2 + r() * 1.8;
      const mat = biome === 'ice' ? std(st.stone, { transparent: true, opacity: 0.9, roughness: 0.15, emissive: 0x2a6a9a, emissiveIntensity: 0.25 }) : stone;
      add(g, new THREE.ConeGeometry(0.55, h, 5), mat, 0, h / 2, 0);
      add(g, new THREE.ConeGeometry(0.3, h * 0.55, 5), mat, 0.5, h * 0.27, 0.2, 0.2, 0, -0.35);
      add(g, new THREE.ConeGeometry(0.25, h * 0.4, 5), mat, -0.4, h * 0.2, -0.3, -0.25, 0, 0.3);
      if (st.glow) {
        const core = add(g, new THREE.OctahedronGeometry(0.16, 0), glowMat(st.glow), 0, h * 0.45, 0.32);
        core.castShadow = false;
      }
      rad = 0.75;
      circles = [{ x, z, r: rad }];
      break;
    }
    case 'stump': {
      // tronco caído
      const len = 2.4 + r();
      add(g, new THREE.CylinderGeometry(0.42, 0.48, len, 8), std(0x6b4a2a), 0, 0.42, 0, 0, 0, Math.PI / 2);
      add(g, new THREE.CylinderGeometry(0.4, 0.4, 0.04, 8), std(0xc9a46a), len / 2 + 0.02, 0.42, 0, 0, 0, Math.PI / 2);
      add(g, new THREE.SphereGeometry(0.35, 6, 4), accent, -0.3, 0.8, 0.1);
      const ax = Math.cos(rot);
      const az = -Math.sin(rot);
      for (let t = -len / 2 + 0.3; t <= len / 2 - 0.2; t += 0.55) circles.push({ x: x + ax * t, z: z + az * t, r: 0.5 });
      rad = len / 2;
      break;
    }
    case 'crate': {
      // pilha de caixotes e um barril
      const wood = std(0x8a5a32);
      add(g, new THREE.BoxGeometry(0.8, 0.8, 0.8), wood, 0, 0.4, 0);
      add(g, new THREE.BoxGeometry(0.7, 0.7, 0.7), wood, 0.15, 1.15, 0.05, 0, 0.4, 0);
      add(g, new THREE.CylinderGeometry(0.32, 0.32, 0.8, 10), std(0x6b4226), 0.75, 0.4, 0.45);
      rad = 0.85;
      circles = [{ x, z, r: rad }];
      break;
    }
  }
  return { mesh: g, circles, x, z, r: rad, alive: true, respawnAt: 0, color: st.stone };
}

// ---------------- marcos do acampamento ----------------

/** Pedra de aprovação: quem espera você se reúne aqui, sob um brilho dourado. */
export function waystone() {
  const g = new THREE.Group();
  const stone = std(0x6a6a78);
  add(g, new THREE.CylinderGeometry(1.5, 1.7, 0.25, 8), stone, 0, 0.12, 0);
  add(g, new THREE.BoxGeometry(0.55, 2.2, 0.4), stone, 0, 1.35, 0, 0, 0.3, 0);
  const rune = glowMat(0xffd23f);
  for (const y of [0.9, 1.4, 1.9]) add(g, new THREE.BoxGeometry(0.3, 0.06, 0.42), rune, 0, y, 0, 0, 0.3, 0).castShadow = false;
  const ring = new THREE.Mesh(new THREE.RingGeometry(1.25, 1.42, 40), new THREE.MeshBasicMaterial({ color: 0xffd23f, transparent: true, opacity: 0.7, toneMapped: false, side: THREE.DoubleSide }));
  ring.rotation.x = -Math.PI / 2;
  ring.position.y = 0.27;
  ring.name = 'ring';
  g.add(ring);
  return g;
}

/** Barraca onde dormem os heróis encerrados. */
export function tent(color = 0x9a4a3a) {
  const g = new THREE.Group();
  const cloth = std(color, { side: THREE.DoubleSide });
  const t = add(g, new THREE.ConeGeometry(1.7, 2.1, 4, 1, true), cloth, 0, 1.05, 0, 0, Math.PI / 4, 0);
  t.scale.z = 1.3;
  add(g, new THREE.CylinderGeometry(0.05, 0.05, 2.5, 5), std(0x5a3a22), 0, 1.25, 0);
  add(g, new THREE.BoxGeometry(0.9, 0.04, 0.6), std(0x3a2a20), 0, 0.03, 1.35);
  // bandeira
  add(g, new THREE.CylinderGeometry(0.03, 0.03, 1, 5), std(0x5a3a22), 0, 2.7, 0);
  add(g, new THREE.BoxGeometry(0.02, 0.3, 0.5), std(0xffd23f), 0, 3.0, 0.25);
  return g;
}

// ---------------- avisos no chão ----------------

/** Área de perigo (estilo ARPG): borda + preenchimento que cresce até o impacto. */
export function dangerCircle(radius: number, color = 0xff3a2a) {
  const g = new THREE.Group();
  const edge = new THREE.Mesh(
    new THREE.RingGeometry(radius * 0.93, radius, 48),
    new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.9, depthWrite: false, toneMapped: false, side: THREE.DoubleSide }),
  );
  const fill = new THREE.Mesh(
    new THREE.CircleGeometry(radius, 48),
    new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.28, depthWrite: false, toneMapped: false, side: THREE.DoubleSide }),
  );
  for (const m of [edge, fill]) {
    m.rotation.x = -Math.PI / 2;
    m.renderOrder = 2;
  }
  edge.position.y = 0.06;
  fill.position.y = 0.05;
  fill.scale.setScalar(0.01);
  g.add(edge, fill);
  g.userData.fill = fill;
  return g;
}

/** Faixa de perigo retangular (investida, tornado), de A para B. */
export function dangerLine(from: THREE.Vector3, to: THREE.Vector3, width: number, color = 0xff3a2a) {
  const len = from.distanceTo(to);
  const g = new THREE.Group();
  g.position.copy(from).setY(0.05);
  g.rotation.y = Math.atan2(to.x - from.x, to.z - from.z);
  const mk = (opacity: number) =>
    new THREE.Mesh(new THREE.PlaneGeometry(width, len), new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthWrite: false, toneMapped: false, side: THREE.DoubleSide }));
  const base = mk(0.16);
  const fill = mk(0.35);
  for (const m of [base, fill]) {
    m.rotation.x = -Math.PI / 2;
    m.renderOrder = 2;
  }
  base.position.z = len / 2;
  // o preenchimento avança a partir do boss
  fill.geometry.translate(0, len / 2, 0);
  fill.scale.y = 0.01;
  // arestas
  for (const s of [-1, 1]) {
    const e = new THREE.Mesh(new THREE.PlaneGeometry(0.07, len), new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.9, depthWrite: false, toneMapped: false, side: THREE.DoubleSide }));
    e.rotation.x = -Math.PI / 2;
    e.position.set((s * width) / 2, 0.01, len / 2);
    g.add(e);
  }
  g.add(base, fill);
  g.userData.fill = fill;
  return g;
}

// ---------------- saque ----------------

export type Rarity = 'normal' | 'magic' | 'rare' | 'unique' | 'divine';

export const RARITY: Record<Rarity, { color: number; beam: boolean; label: string }> = {
  normal: { color: 0xe8e8e8, beam: false, label: 'comum' },
  magic: { color: 0x7a8cff, beam: false, label: 'mágico' },
  rare: { color: 0xffe066, beam: true, label: 'raro' },
  unique: { color: 0xff8a2a, beam: true, label: 'único' },
  divine: { color: 0x5affd8, beam: true, label: 'divino' },
};

const LOOT: Record<Rarity, string[]> = {
  normal: ['Fragmento de Token', 'Lasca de Contexto', 'Poção de Café', 'Pergaminho de Prompt', 'Orbe de Cache'],
  magic: ['Anel do Hot Reload', 'Botas do Deploy Rápido', 'Luvas do Grep Certeiro', 'Capuz do Lint', 'Cinto do Typecheck'],
  rare: ['Elmo do Commit Atômico', 'Escudo do Rollback', 'Cajado da Refatoração', 'Arco do Teste Verde', 'Brincos do Diff Limpo'],
  unique: ['Espada do Merge Sem Conflito', 'Tomo da Documentação Perdida', 'Coroa do Zero Bugs', 'Manto do Cache Quente', 'Machado do Monolito Partido'],
  divine: ['Relíquia do Prompt Perfeito', 'Orbe da Janela Infinita', 'Cálice do Build Verde Eterno'],
};

export const CURRENCY = ['Fragmento de Token', 'Orbe de Cache', 'Lasca de Contexto'];

export function rollRarity(luck = 0): Rarity {
  const x = Math.random() - luck * 0.08;
  return x < 0.04 ? 'divine' : x < 0.14 ? 'unique' : x < 0.36 ? 'rare' : x < 0.66 ? 'magic' : 'normal';
}

export function lootName(rarity: Rarity) {
  const list = LOOT[rarity];
  return list[Math.floor(Math.random() * list.length)];
}

/** Item caído no chão, com feixe de luz (raros para cima) e etiqueta clicável estilo ARPG. */
export function lootDrop(name: string, rarity: Rarity) {
  const info = RARITY[rarity];
  const g = new THREE.Group();
  const item = new THREE.Group();
  item.name = 'item';
  g.add(item);
  const mat = new THREE.MeshStandardMaterial({ color: info.color, emissive: info.color, emissiveIntensity: 0.6, flatShading: true, roughness: 0.4, metalness: 0.3 });
  const shape = Math.floor(Math.random() * 3);
  if (shape === 0) add(item, new THREE.OctahedronGeometry(0.18, 0), mat, 0, 0.25, 0);
  else if (shape === 1) add(item, new THREE.BoxGeometry(0.34, 0.08, 0.24), mat, 0, 0.08, 0, 0, Math.random() * 3, 0);
  else add(item, new THREE.TorusGeometry(0.14, 0.05, 6, 10), mat, 0, 0.16, 0, Math.PI / 2.4, 0, 0);
  if (info.beam) {
    const beam = new THREE.Mesh(
      new THREE.CylinderGeometry(0.06, 0.16, 7, 8, 1, true),
      new THREE.MeshBasicMaterial({ color: info.color, transparent: true, opacity: 0.45, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false, side: THREE.DoubleSide }),
    );
    beam.position.y = 3.5;
    beam.name = 'beam';
    g.add(beam);
  }
  const el = document.createElement('div');
  const inner = document.createElement('div');
  inner.className = `a3-loot is-${rarity}`;
  inner.textContent = name;
  el.appendChild(inner);
  const label = new CSS2DObject(el);
  label.position.set(0, 0.7, 0);
  label.visible = false;
  g.add(label);
  return { group: g, label, el };
}

// ---------------- otimização ----------------

/**
 * Junta as malhas estáticas do cenário (mesmo material visual) numa só, para
 * cortar chamadas de desenho: o cenário de um reino tem ~200 peças e vira ~20.
 * Ficam de fora: o que se mexe (userData.float, peças nomeadas), texturas,
 * transparências e partículas.
 */
export function mergeStatic(root: THREE.Object3D) {
  root.updateMatrixWorld(true);
  const groups = new Map<string, { mat: THREE.MeshStandardMaterial | THREE.MeshBasicMaterial; geos: THREE.BufferGeometry[]; cast: boolean; receive: boolean }>();
  const remove: THREE.Mesh[] = [];
  const moving = (o: THREE.Object3D) => {
    for (let p: THREE.Object3D | null = o; p && p !== root; p = p.parent) if (p.userData.float !== undefined || p.name) return true;
    return false;
  };
  root.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh || (m as unknown as THREE.SkinnedMesh).isSkinnedMesh || Array.isArray(m.material) || moving(m)) return;
    const mat = m.material as THREE.MeshStandardMaterial;
    if (mat.map || mat.transparent || !(mat.isMeshStandardMaterial || (mat as unknown as THREE.MeshBasicMaterial).isMeshBasicMaterial)) return;
    const key = [mat.type, mat.color.getHexString(), mat.emissive?.getHexString() ?? '', mat.emissiveIntensity ?? 0, mat.roughness ?? 0, mat.metalness ?? 0, mat.flatShading, mat.side, mat.toneMapped, mat.polygonOffset, m.castShadow, m.receiveShadow].join('|');
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { mat: mat.clone(), geos: [], cast: m.castShadow, receive: m.receiveShadow }));
    const geo = (m.geometry.index ? m.geometry.toNonIndexed() : m.geometry.clone()).applyMatrix4(m.matrixWorld);
    for (const name of Object.keys(geo.attributes)) if (name !== 'position' && name !== 'normal') geo.deleteAttribute(name);
    if (!geo.attributes.normal) geo.computeVertexNormals();
    g.geos.push(geo);
    remove.push(m);
  });
  for (const m of remove) {
    m.removeFromParent();
    m.geometry.dispose();
    (m.material as THREE.Material).dispose();
  }
  const inv = new THREE.Matrix4().copy(root.matrixWorld).invert();
  for (const g of groups.values()) {
    const merged = mergeGeometries(g.geos, false);
    for (const x of g.geos) x.dispose();
    if (!merged) continue;
    merged.applyMatrix4(inv);
    const mesh = new THREE.Mesh(merged, g.mat);
    mesh.castShadow = g.cast;
    mesh.receiveShadow = g.receive;
    root.add(mesh);
  }
}
