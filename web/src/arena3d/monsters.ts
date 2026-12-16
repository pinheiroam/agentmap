import * as THREE from 'three';

/**
 * Bosses procedurais: criaturas low-poly montadas com primitivas do Three.js,
 * no mesmo estilo dos cenários, com animação feita em código (sem modelos externos).
 *
 * Cada criatura olha para +z (como os modelos KayKit) e expõe partes nomeadas
 * (braços, mandíbula, cabeça, cauda, asas, tentáculos...) que o animador move
 * conforme o "clipe" pedido pela Arena (Idle_Combat, Spellcast_Shoot, Hit_A...).
 */
export type MonsterKind =
  | 'treant'
  | 'mushroom'
  | 'eye'
  | 'mimic'
  | 'scorpion'
  | 'worm'
  | 'golem'
  | 'yeti'
  | 'dragon'
  | 'lava'
  | 'jelly'
  | 'crystal';

type Mode = 'idle' | 'walk' | 'run' | 'roar' | 'hit' | 'cast' | 'shoot' | 'spin' | 'slam' | 'death' | 'rise';

/** Nomes de clipe que a Arena usa (os mesmos dos modelos KayKit) → movimento e duração. */
const CLIPS: Record<string, [Mode, number]> = {
  Idle_Combat: ['idle', 2],
  Idle: ['idle', 2],
  Walking_A: ['walk', 0.9],
  Running_A: ['run', 0.42],
  Taunt: ['roar', 1.6],
  Hit_A: ['hit', 0.45],
  Hit_B: ['hit', 0.5],
  Death_A: ['death', 2.2],
  Death_C_Skeletons: ['death', 2.2],
  Skeletons_Awaken_Floor: ['rise', 1.9],
  Spellcast_Shoot: ['cast', 1.1],
  Spellcast_Long: ['cast', 1.5],
  Spellcast_Summon: ['cast', 1.4],
  Spellcast_Raise: ['cast', 1.4],
  '1H_Ranged_Shooting': ['shoot', 1.5],
  '2H_Melee_Attack_Spinning': ['spin', 1.3],
  '2H_Melee_Attack_Spin': ['spin', 1.1],
  '1H_Melee_Attack_Jump_Chop': ['slam', 1.4],
};

interface Wave {
  o: THREE.Object3D;
  axis: 'x' | 'y' | 'z';
  amp: number;
  speed: number;
  phase: number;
}

/** O que cada construtor devolve: o corpo e as partes que se mexem. */
interface Build {
  body: THREE.Group;
  /** Pivôs dos ombros (esquerdo em +x). Erguer = girar para a frente. */
  arms?: [THREE.Object3D, THREE.Object3D];
  /** Mandíbulas / tampas: abrem girando em x por `a` radianos. */
  jaws?: { o: THREE.Object3D; a: number }[];
  head?: THREE.Object3D;
  /** Corrente de segmentos (cauda, pescoço): balança e dá o bote nos ataques. */
  tail?: THREE.Object3D[];
  wings?: [THREE.Object3D, THREE.Object3D];
  wave?: Wave[];
  spin?: { o: THREE.Object3D; speed: number }[];
  /** Flutua a esta altura (não tomba ao morrer, despenca). */
  float?: number;
}

// ---------------- primitivas ----------------

const mat = (color: number, extra: THREE.MeshStandardMaterialParameters = {}) =>
  new THREE.MeshStandardMaterial({ color, flatShading: true, roughness: 0.85, ...extra });
const glow = (color: number, intensity = 1.6, extra: THREE.MeshStandardMaterialParameters = {}) =>
  mat(color, { emissive: color, emissiveIntensity: intensity, roughness: 0.4, ...extra });

function add<T extends THREE.Object3D>(parent: THREE.Object3D, o: T, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0) {
  o.position.set(x, y, z);
  o.rotation.set(rx, ry, rz);
  parent.add(o);
  return o;
}
function m(parent: THREE.Object3D, geo: THREE.BufferGeometry, material: THREE.Material, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0) {
  return add(parent, new THREE.Mesh(geo, material), x, y, z, rx, ry, rz);
}
function pivot(parent: THREE.Object3D, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0) {
  return add(parent, new THREE.Group(), x, y, z, rx, ry, rz);
}
/** Olho brilhante. O nome "Eyes" faz a Arena pintá-lo com a cor do boss. */
function eye(parent: THREE.Object3D, x: number, y: number, z: number, r: number) {
  const e = m(parent, new THREE.SphereGeometry(r, 10, 8), glow(0xffffff, 2), x, y, z);
  e.name = 'Eyes';
  return e;
}
function teeth(parent: THREE.Object3D, n: number, width: number, y: number, z: number, size: number, down = true, color = 0xf4efe0) {
  const t = mat(color);
  for (let i = 0; i < n; i++) {
    const x = -width / 2 + (width * (i + 0.5)) / n;
    m(parent, new THREE.ConeGeometry(size * 0.45, size, 4), t, x, y, z, down ? Math.PI : 0);
  }
}
/** Corrente de segmentos encaixados (tentáculo, cauda, pescoço). Devolve os pivôs. */
function chain(parent: THREE.Object3D, n: number, len: number, r0: number, r1: number, material: THREE.Material, dir: 'down' | 'back' | 'up' = 'down') {
  const pivots: THREE.Group[] = [];
  let p: THREE.Object3D = parent;
  for (let i = 0; i < n; i++) {
    const g = pivot(p, 0, i === 0 ? 0 : dir === 'down' ? -len : dir === 'up' ? len : 0, i === 0 ? 0 : dir === 'back' ? -len : 0);
    const r = r0 + ((r1 - r0) * i) / Math.max(1, n - 1);
    const seg = new THREE.Mesh(new THREE.CylinderGeometry(r, r * 0.85, len * 1.05, 7), material);
    if (dir === 'down') seg.position.y = -len / 2;
    else if (dir === 'up') seg.position.y = len / 2;
    else {
      seg.rotation.x = Math.PI / 2;
      seg.position.z = -len / 2;
    }
    g.add(seg);
    pivots.push(g);
    p = g;
  }
  return pivots;
}
const waves = (os: THREE.Object3D[], axis: Wave['axis'], amp: number, speed: number, phase = 0, step = 0.6): Wave[] =>
  os.map((o, i) => ({ o, axis, amp, speed, phase: phase + i * step }));

// ---------------- criaturas ----------------

const BUILDERS: Record<MonsterKind, () => Build> = {
  /** Ent Ancião: tronco vivo com copa frondosa, galhos como braços e raízes como pés. */
  treant() {
    const body = new THREE.Group();
    const bark = mat(0x6b4a2e);
    const dark = mat(0x4a321e);
    const leaf = [mat(0x3f8a3a), mat(0x5aa846), mat(0x2f6b34)];
    m(body, new THREE.CylinderGeometry(0.42, 0.62, 1.7, 8), bark, 0, 0.95, 0);
    m(body, new THREE.CylinderGeometry(0.5, 0.42, 0.5, 8), bark, 0, 1.95, 0);
    // casca com veios
    for (let i = 0; i < 6; i++) m(body, new THREE.BoxGeometry(0.08, 1.3, 0.08), dark, Math.cos(i) * 0.5, 1, Math.sin(i) * 0.5, 0, 0, (i % 2 ? 1 : -1) * 0.08);
    // rosto entalhado
    m(body, new THREE.BoxGeometry(0.55, 0.12, 0.12), dark, 0, 1.72, 0.44);
    eye(body, -0.16, 1.58, 0.46, 0.07);
    eye(body, 0.16, 1.58, 0.46, 0.07);
    const jaw = pivot(body, 0, 1.3, 0.38);
    m(jaw, new THREE.BoxGeometry(0.38, 0.16, 0.14), mat(0x1a0f08), 0, -0.06, 0.06);
    teeth(jaw, 4, 0.34, 0.0, 0.12, 0.08);
    // copa
    const head = pivot(body, 0, 2.15, 0);
    const clumps: [number, number, number, number][] = [
      [0, 0.5, 0, 0.75], [-0.6, 0.25, 0.1, 0.55], [0.6, 0.3, -0.1, 0.55], [0, 0.35, -0.55, 0.55], [0.2, 0.9, 0.1, 0.45], [-0.3, 0.75, -0.3, 0.4],
    ];
    clumps.forEach(([x, y, z, r], i) => m(head, new THREE.IcosahedronGeometry(r, 0), leaf[i % 3], x, y, z, i, i * 2, 0));
    for (let i = 0; i < 5; i++) m(head, new THREE.SphereGeometry(0.07, 6, 5), glow(0xffe066, 1.2), Math.cos(i * 1.3) * 0.7, 0.3 + (i % 3) * 0.25, Math.sin(i * 1.3) * 0.5 + 0.2);
    // braços de galho
    const arm = (side: number) => {
      const s = pivot(body, side * 0.5, 1.75, 0, 0, 0, side * 0.35);
      m(s, new THREE.CylinderGeometry(0.12, 0.16, 1.1, 6), bark, 0, -0.55, 0);
      const fore = pivot(s, 0, -1.05, 0, -0.4);
      m(fore, new THREE.CylinderGeometry(0.08, 0.12, 0.8, 6), bark, 0, -0.4, 0);
      for (let k = -1; k <= 1; k++) m(fore, new THREE.ConeGeometry(0.05, 0.45, 5), dark, k * 0.08, -0.95, 0.05, 0, 0, k * 0.4 + Math.PI);
      m(fore, new THREE.IcosahedronGeometry(0.22, 0), leaf[1], side * 0.1, -0.2, 0.05);
      return s;
    };
    const arms: [THREE.Group, THREE.Group] = [arm(1), arm(-1)];
    // raízes
    const roots: THREE.Object3D[] = [];
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2;
      const r = pivot(body, Math.sin(a) * 0.45, 0.25, Math.cos(a) * 0.45, 0, a, 0);
      m(r, new THREE.ConeGeometry(0.14, 0.9, 5), bark, 0, -0.1, 0.35, Math.PI / 2 + 0.35);
      roots.push(r);
    }
    return { body, arms, jaws: [{ o: jaw, a: 0.5 }], head, wave: [...waves(roots, 'x', 0.05, 1.2, 0, 1)] };
  },

  /** Fungorax, o Cogumelo Rei: chapéu gigante pintado, coroa de esporos e boca no caule. */
  mushroom() {
    const body = new THREE.Group();
    const stem = mat(0xefe2c4);
    m(body, new THREE.CylinderGeometry(0.45, 0.6, 1.4, 10), stem, 0, 0.7, 0);
    m(body, new THREE.SphereGeometry(0.5, 10, 8), stem, 0, 1.2, 0);
    // saia (anel) do cogumelo
    m(body, new THREE.CylinderGeometry(0.62, 0.5, 0.15, 12), mat(0xd9caa4), 0, 1.45, 0);
    eye(body, -0.18, 1.2, 0.43, 0.09);
    eye(body, 0.18, 1.2, 0.43, 0.09);
    const jaw = pivot(body, 0, 0.92, 0.42);
    m(jaw, new THREE.SphereGeometry(0.16, 8, 6, 0, Math.PI * 2, Math.PI / 2, Math.PI / 2), mat(0x3a1020), 0, 0.02, 0);
    teeth(jaw, 3, 0.24, -0.02, 0.1, 0.07, false);
    const head = pivot(body, 0, 1.6, 0);
    const cap = m(head, new THREE.SphereGeometry(1.15, 14, 8, 0, Math.PI * 2, 0, Math.PI / 2), mat(0xc8283a), 0, 0, 0);
    cap.scale.y = 0.75;
    m(head, new THREE.CircleGeometry(1.15, 14), mat(0xf0d7b0, { side: THREE.DoubleSide }), 0, 0.01, 0, Math.PI / 2);
    for (let i = 0; i < 9; i++) {
      const a = i * 2.4;
      const e = 0.35 + (i % 3) * 0.3;
      const p = new THREE.Vector3(Math.cos(a) * Math.sin(e), Math.cos(e) * 0.75, Math.sin(a) * Math.sin(e)).multiplyScalar(1.13);
      m(head, new THREE.SphereGeometry(0.11 + (i % 2) * 0.05, 6, 4), mat(0xfff6e6), p.x, p.y, p.z);
    }
    // bracinhos
    const arm = (side: number) => {
      const s = pivot(body, side * 0.5, 1.0, 0, 0, 0, side * 0.5);
      m(s, new THREE.CylinderGeometry(0.09, 0.12, 0.6, 6), stem, 0, -0.3, 0);
      m(s, new THREE.SphereGeometry(0.13, 6, 5), stem, 0, -0.62, 0);
      return s;
    };
    // anel de esporos brilhantes girando em volta
    const ring = pivot(body, 0, 1.0, 0);
    for (let i = 0; i < 10; i++) {
      const a = (i / 10) * Math.PI * 2;
      m(ring, new THREE.IcosahedronGeometry(0.07, 0), glow(i % 2 ? 0x9dff6a : 0xd8ff8a, 2), Math.cos(a) * 1.5, Math.sin(i * 1.7) * 0.4, Math.sin(a) * 1.5);
    }
    // cogumelinhos aos pés
    for (let i = 0; i < 5; i++) {
      const a = i * 1.3 + 0.4;
      const g = pivot(body, Math.cos(a) * 0.9, 0, Math.sin(a) * 0.9);
      m(g, new THREE.CylinderGeometry(0.05, 0.06, 0.25, 6), stem, 0, 0.12, 0);
      m(g, new THREE.SphereGeometry(0.14, 8, 4, 0, Math.PI * 2, 0, Math.PI / 2), mat(i % 2 ? 0xc8283a : 0xe07a2a), 0, 0.24, 0);
    }
    return { body, arms: [arm(1), arm(-1)], jaws: [{ o: jaw, a: 0.6 }], head, spin: [{ o: ring, speed: 0.8 }] };
  },

  /** Olho Vigilante: esfera flutuante com um olho enorme, boca dentada e tentáculos. */
  eye() {
    const body = new THREE.Group();
    const skin = mat(0x5a3a7a);
    const core = pivot(body, 0, 1.75, 0);
    m(core, new THREE.SphereGeometry(0.85, 16, 12), skin);
    // olho
    m(core, new THREE.SphereGeometry(0.42, 14, 10), mat(0xf4f0e8, { roughness: 0.3 }), 0, 0.28, 0.5);
    const iris = m(core, new THREE.SphereGeometry(0.24, 12, 8), glow(0xffffff, 2), 0, 0.28, 0.86);
    iris.scale.z = 0.35;
    iris.name = 'Eyes';
    m(core, new THREE.SphereGeometry(0.1, 8, 6), mat(0x050308), 0, 0.28, 0.93).scale.z = 0.4;
    // sobrancelha zangada
    for (const s of [-1, 1]) m(core, new THREE.BoxGeometry(0.4, 0.08, 0.12), skin, s * 0.2, 0.72, 0.62, -0.3, 0, s * -0.35);
    // boca
    const jaw = pivot(core, 0, -0.38, 0.62);
    m(jaw, new THREE.BoxGeometry(0.6, 0.08, 0.22), mat(0x1a0820), 0, -0.04, 0);
    teeth(jaw, 6, 0.55, 0.04, 0.08, 0.1, false);
    teeth(core, 6, 0.55, -0.33, 0.72, 0.1, true);
    // coroa de espinhos (talos com olhinhos)
    const stalks: THREE.Object3D[] = [];
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI - Math.PI / 2;
      const st = pivot(core, Math.sin(a) * 0.5, 0.65, Math.cos(a) * 0.1 - 0.15, -0.3, 0, -Math.sin(a) * 0.7);
      m(st, new THREE.CylinderGeometry(0.035, 0.05, 0.6, 5), skin, 0, 0.3, 0);
      m(st, new THREE.SphereGeometry(0.08, 6, 5), glow(0xd070ff, 1.5), 0, 0.62, 0);
      stalks.push(st);
    }
    // tentáculos
    const tentacles: Wave[] = [];
    for (let i = 0; i < 7; i++) {
      const a = (i / 7) * Math.PI * 2;
      const base = pivot(core, Math.cos(a) * 0.45, -0.6, Math.sin(a) * 0.45, Math.sin(a) * 0.3, 0, -Math.cos(a) * 0.3);
      const segs = chain(base, 5, 0.22, 0.09, 0.03, skin, 'down');
      tentacles.push(...waves(segs, 'x', 0.22, 2.2, i * 0.9, 0.7), ...waves(segs, 'z', 0.15, 1.7, i * 1.3, 0.5));
    }
    return { body, jaws: [{ o: jaw, a: 0.6 }], head: core, float: 0.25, wave: [...tentacles, ...waves(stalks, 'z', 0.15, 1.4, 0, 1.1)] };
  },

  /** Mímico Faminto: um baú de tesouro com dentes, língua e patas de aranha. */
  mimic() {
    const body = new THREE.Group();
    const wood = mat(0x7a4a24);
    const gold = mat(0xd9a640, { metalness: 0.6, roughness: 0.4 });
    const box = pivot(body, 0, 0.75, 0);
    m(box, new THREE.BoxGeometry(1.6, 0.8, 1.1), wood, 0, 0.4, 0);
    for (const x of [-0.6, 0, 0.6]) m(box, new THREE.BoxGeometry(0.1, 0.82, 1.12), gold, x, 0.4, 0);
    m(box, new THREE.BoxGeometry(1.5, 0.1, 1.0), mat(0x2a0a10), 0, 0.81, 0);
    teeth(box, 8, 1.45, 0.88, 0.5, 0.16, false);
    // olhos no escuro do baú
    eye(box, -0.3, 0.95, 0.1, 0.09);
    eye(box, 0.3, 0.95, 0.1, 0.09);
    // língua
    const tongue = pivot(box, 0, 0.85, 0.2, -1.2);
    const tsegs = chain(tongue, 4, 0.22, 0.1, 0.05, mat(0xd04a6a), 'down');
    // tampa (abre para cima: ângulo negativo)
    const lid = pivot(box, 0, 0.8, -0.55);
    const top = m(lid, new THREE.CylinderGeometry(0.55, 0.55, 1.6, 10, 1, false, 0, Math.PI), wood, 0, 0, 0.55, 0, 0, Math.PI / 2);
    top.scale.set(1, 1, 1);
    for (const x of [-0.6, 0, 0.6]) m(lid, new THREE.CylinderGeometry(0.57, 0.57, 0.1, 10, 1, false, 0, Math.PI), gold, x, 0, 0.55, 0, 0, Math.PI / 2);
    m(lid, new THREE.BoxGeometry(0.22, 0.3, 0.08), gold, 0, -0.05, 1.12);
    teeth(lid, 8, 1.45, -0.08, 1.0, 0.16, true);
    // patas
    const legs: THREE.Object3D[] = [];
    for (let i = 0; i < 6; i++) {
      const side = i < 3 ? 1 : -1;
      const z = ((i % 3) - 1) * 0.4;
      const l = pivot(box, side * 0.75, 0.2, z, 0, 0, side * 0.9);
      m(l, new THREE.CylinderGeometry(0.05, 0.07, 0.6, 5), mat(0x3a2418), 0, -0.3, 0);
      const k = pivot(l, 0, -0.6, 0, 0, 0, -side * 1.4);
      m(k, new THREE.ConeGeometry(0.06, 0.7, 5), mat(0x3a2418), 0, -0.35, 0, Math.PI);
      legs.push(l);
    }
    return {
      body,
      jaws: [{ o: lid, a: -0.9 }],
      head: box,
      wave: [...waves(tsegs, 'x', 0.35, 3, 0, 0.8), ...waves(tsegs, 'z', 0.25, 2.3, 1, 0.8), ...waves(legs, 'x', 0.15, 3.2, 0, 1.7)],
    };
  },

  /** Escorpião Colossal: carapaça dourada, pinças, oito patas e ferrão que dá o bote. */
  scorpion() {
    const body = new THREE.Group();
    const shell = mat(0xc8913a, { metalness: 0.2, roughness: 0.55 });
    const dark = mat(0x7a4f1e);
    const torso = pivot(body, 0, 0.75, 0);
    const t = m(torso, new THREE.SphereGeometry(0.75, 10, 8), shell);
    t.scale.set(1, 0.5, 1.3);
    for (let i = 0; i < 4; i++) {
      const r = m(torso, new THREE.SphereGeometry(0.6 - i * 0.05, 8, 6), i % 2 ? shell : dark, 0, 0.05, -0.55 - i * 0.28);
      r.scale.set(1, 0.45, 0.6);
    }
    const head = pivot(torso, 0, 0.05, 0.85);
    const h = m(head, new THREE.SphereGeometry(0.42, 10, 8), shell);
    h.scale.set(1.1, 0.55, 0.9);
    for (let i = 0; i < 4; i++) eye(head, -0.15 + (i % 2) * 0.3, 0.18 + Math.floor(i / 2) * 0.07, 0.28 - Math.floor(i / 2) * 0.08, 0.05);
    const jaw = pivot(head, 0, -0.08, 0.32);
    for (const s of [-1, 1]) m(jaw, new THREE.ConeGeometry(0.05, 0.3, 4), dark, s * 0.1, 0, 0.12, Math.PI / 2, 0, s * 0.3);
    // pinças
    const claw = (side: number) => {
      const s = pivot(torso, side * 0.6, 0.05, 0.6, -1.3, side * 0.3, 0);
      m(s, new THREE.CylinderGeometry(0.1, 0.13, 0.7, 6), shell, 0, -0.35, 0);
      const f = pivot(s, 0, -0.7, 0, -0.8, 0, 0);
      m(f, new THREE.CylinderGeometry(0.09, 0.1, 0.6, 6), shell, 0, -0.3, 0);
      const pinch = pivot(f, 0, -0.65, 0);
      const p = m(pinch, new THREE.SphereGeometry(0.26, 8, 6), shell);
      p.scale.set(0.8, 1.2, 0.7);
      m(pinch, new THREE.ConeGeometry(0.09, 0.5, 5), dark, -0.1, -0.4, 0, Math.PI, 0, -0.25);
      m(pinch, new THREE.ConeGeometry(0.07, 0.42, 5), dark, 0.12, -0.36, 0, Math.PI, 0, 0.35);
      return s;
    };
    // patas
    const legs: THREE.Object3D[] = [];
    for (let i = 0; i < 8; i++) {
      const side = i < 4 ? 1 : -1;
      const z = 0.35 - (i % 4) * 0.32;
      const l = pivot(torso, side * 0.6, 0, z, 0, 0, side * 0.6);
      m(l, new THREE.CylinderGeometry(0.05, 0.07, 0.6, 5), dark, side * 0.15, -0.25, 0, 0, 0, side * -0.4);
      m(l, new THREE.ConeGeometry(0.06, 0.6, 5), dark, side * 0.45, -0.7, 0, Math.PI, 0, side * 0.3);
      legs.push(l);
    }
    // cauda que sobe e curva sobre o corpo
    const tailBase = pivot(torso, 0, 0.1, -1.4, -0.9);
    const tail = chain(tailBase, 6, 0.38, 0.17, 0.1, shell, 'up');
    tail.forEach((s, i) => i > 0 && (s.rotation.x = 0.45));
    const sting = pivot(tail[tail.length - 1], 0, 0.38, 0, 0.6);
    m(sting, new THREE.SphereGeometry(0.2, 8, 6), glow(0xffb03a, 0.8), 0, 0.1, 0);
    m(sting, new THREE.ConeGeometry(0.07, 0.45, 6), mat(0x2a1a0a), 0, 0.35, 0.05, 0.5);
    return { body, arms: [claw(1), claw(-1)], jaws: [{ o: jaw, a: 0.4 }], head, tail, wave: waves(legs, 'x', 0.18, 4, 0, 1.9) };
  },

  /** Verme das Dunas: um verme colossal que irrompe da areia com uma bocarra em pétalas. */
  worm() {
    const body = new THREE.Group();
    const skin = mat(0xb07a4a);
    const band = mat(0x8a5a32);
    // monte de areia
    const mound = m(body, new THREE.SphereGeometry(1.2, 12, 6, 0, Math.PI * 2, 0, Math.PI / 2), mat(0xe3b96f), 0, 0, 0);
    mound.scale.y = 0.35;
    for (let i = 0; i < 6; i++) m(body, new THREE.DodecahedronGeometry(0.2, 0), mat(0xc79a58), Math.cos(i) * 1.2, 0.08, Math.sin(i) * 1.2);
    // corpo segmentado que se curva para a frente
    const segs: THREE.Group[] = [];
    let p: THREE.Object3D = pivot(body, 0, 0.1, -0.2);
    for (let i = 0; i < 7; i++) {
      const g = pivot(p, 0, i === 0 ? 0 : 0.42, 0, i > 2 ? 0.16 : 0.02);
      const r = 0.55 - i * 0.025;
      m(g, new THREE.CylinderGeometry(r, r * 1.04, 0.44, 12), i % 2 ? skin : band, 0, 0.21, 0);
      for (let k = 0; k < 4; k++) m(g, new THREE.ConeGeometry(0.06, 0.2, 4), mat(0x5a3a1e), Math.cos(k * 1.57 + i) * r, 0.2, Math.sin(k * 1.57 + i) * r, 0, 0, Math.cos(k * 1.57 + i) * -1.2);
      segs.push(g);
      p = g;
    }
    // cabeça: bocarra com 4 pétalas e anéis de dentes
    const head = pivot(p, 0, 0.44, 0);
    m(head, new THREE.CylinderGeometry(0.42, 0.5, 0.18, 12), band, 0, 0.05, 0);
    m(head, new THREE.CircleGeometry(0.38, 12), mat(0x3a0a12), 0, 0.15, 0, -Math.PI / 2);
    for (let k = 0; k < 10; k++) {
      const a = (k / 10) * Math.PI * 2;
      m(head, new THREE.ConeGeometry(0.04, 0.18, 4), mat(0xf4efe0), Math.cos(a) * 0.3, 0.2, Math.sin(a) * 0.3, -Math.sin(a) * 0.5, 0, Math.cos(a) * 0.5);
    }
    const core = m(head, new THREE.SphereGeometry(0.12, 8, 6), glow(0xffffff, 2), 0, 0.12, 0);
    core.name = 'Eyes';
    const jaws: Build['jaws'] = [];
    for (let k = 0; k < 4; k++) {
      const a = (k / 4) * Math.PI * 2 + Math.PI / 4;
      const holder = pivot(head, Math.cos(a) * 0.42, 0.12, Math.sin(a) * 0.42, 0, -a + Math.PI / 2, 0);
      const petal = pivot(holder, 0, 0, 0, -0.2);
      const pm = m(petal, new THREE.ConeGeometry(0.28, 0.75, 5), skin, 0, 0.34, 0);
      pm.scale.z = 0.35;
      teeth(petal, 2, 0.2, 0.3, -0.08, 0.12, false);
      jaws.push({ o: petal, a: 0.7 });
    }
    return { body, jaws, tail: segs.slice(1), head, wave: waves(segs.slice(1), 'z', 0.04, 1.3, 0, 0.5) };
  },

  /** Golem de Gelo: blocos de gelo translúcido, punhos de pedra e cristais nos ombros. */
  golem() {
    const body = new THREE.Group();
    const ice = mat(0x9fd8f5, { roughness: 0.25, metalness: 0.1, transparent: true, opacity: 0.92 });
    const deep = mat(0x5f9ccc, { roughness: 0.3 });
    const stone = mat(0x6f7f8f);
    for (const s of [-1, 1]) {
      m(body, new THREE.BoxGeometry(0.38, 0.8, 0.42), deep, s * 0.35, 0.4, 0);
      m(body, new THREE.BoxGeometry(0.45, 0.2, 0.55), stone, s * 0.35, 0.1, 0.05);
    }
    const torso = pivot(body, 0, 0.8, 0);
    const chest = m(torso, new THREE.DodecahedronGeometry(0.75, 0), ice, 0, 0.6, 0);
    chest.scale.set(1.2, 1, 0.85);
    m(torso, new THREE.OctahedronGeometry(0.22, 0), glow(0x7fe6ff, 2.2), 0, 0.65, 0.5);
    for (const s of [-1, 1]) {
      for (let k = 0; k < 3; k++) {
        const c = m(torso, new THREE.OctahedronGeometry(0.16 + k * 0.04, 0), ice, s * (0.7 + k * 0.1), 1.15 + k * 0.12, -0.1 - k * 0.12, 0, 0, s * -0.4);
        c.scale.y = 2.4;
      }
    }
    const head = pivot(torso, 0, 1.3, 0.1);
    m(head, new THREE.BoxGeometry(0.5, 0.42, 0.45), deep, 0, 0.2, 0);
    m(head, new THREE.BoxGeometry(0.56, 0.1, 0.5), stone, 0, 0.38, 0);
    eye(head, -0.12, 0.24, 0.23, 0.06);
    eye(head, 0.12, 0.24, 0.23, 0.06);
    const jaw = pivot(head, 0, 0.05, 0.05);
    m(jaw, new THREE.BoxGeometry(0.44, 0.12, 0.4), stone, 0, -0.04, 0.02);
    const arm = (side: number) => {
      const s = pivot(torso, side * 0.95, 0.95, 0, 0, 0, side * 0.12);
      m(s, new THREE.DodecahedronGeometry(0.3, 0), stone, 0, 0, 0);
      m(s, new THREE.BoxGeometry(0.34, 0.75, 0.34), ice, 0, -0.5, 0);
      const fist = m(s, new THREE.DodecahedronGeometry(0.38, 0), deep, 0, -1.05, 0.05);
      fist.scale.set(1, 1.1, 1);
      return s;
    };
    return { body, arms: [arm(1), arm(-1)], jaws: [{ o: jaw, a: 0.35 }], head };
  },

  /** Yeti Ancestral: montanha de pelo branco, chifres curvos e presas de gelo. */
  yeti() {
    const body = new THREE.Group();
    const fur = mat(0xf2f6fa, { roughness: 1 });
    const shade = mat(0xd4dde6, { roughness: 1 });
    const skin = mat(0x6f8aa6);
    for (const s of [-1, 1]) {
      m(body, new THREE.CylinderGeometry(0.22, 0.28, 0.7, 7), fur, s * 0.35, 0.35, 0);
      m(body, new THREE.BoxGeometry(0.35, 0.14, 0.5), skin, s * 0.35, 0.06, 0.1);
    }
    const torso = pivot(body, 0, 0.75, 0);
    m(torso, new THREE.IcosahedronGeometry(0.85, 1), fur, 0, 0.6, 0).scale.set(1.1, 1, 0.9);
    for (let i = 0; i < 10; i++) m(torso, new THREE.IcosahedronGeometry(0.25, 0), i % 2 ? fur : shade, Math.cos(i * 2.1) * 0.75, 0.3 + (i % 4) * 0.28, Math.sin(i * 2.1) * 0.55);
    m(torso, new THREE.SphereGeometry(0.45, 8, 6), skin, 0, 0.55, 0.45).scale.set(1, 1.2, 0.5);
    const head = pivot(torso, 0, 1.35, 0.25);
    m(head, new THREE.IcosahedronGeometry(0.45, 1), fur, 0, 0.15, 0);
    const face = m(head, new THREE.SphereGeometry(0.3, 8, 6), skin, 0, 0.1, 0.28);
    face.scale.set(1, 0.9, 0.5);
    eye(head, -0.11, 0.18, 0.43, 0.05);
    eye(head, 0.11, 0.18, 0.43, 0.05);
    m(head, new THREE.BoxGeometry(0.34, 0.06, 0.06), shade, 0, 0.26, 0.42, 0.2);
    for (const s of [-1, 1]) {
      const horn = pivot(head, s * 0.35, 0.35, 0);
      const segs = chain(horn, 3, 0.18, 0.08, 0.03, mat(0xc9b896), 'up');
      segs.forEach((g, i) => (g.rotation.z = s * -(0.5 + i * 0.25)));
    }
    const jaw = pivot(head, 0, -0.05, 0.25);
    m(jaw, new THREE.BoxGeometry(0.4, 0.1, 0.22), skin, 0, -0.05, 0.08);
    m(jaw, new THREE.BoxGeometry(0.3, 0.06, 0.15), mat(0x5a1a2a), 0, 0.01, 0.1);
    for (const s of [-1, 1]) m(jaw, new THREE.ConeGeometry(0.04, 0.2, 4), mat(0xdff6ff), s * 0.13, 0.08, 0.15);
    const arm = (side: number) => {
      const s = pivot(torso, side * 0.85, 1.0, 0, 0, 0, side * 0.15);
      m(s, new THREE.CylinderGeometry(0.22, 0.26, 1.0, 7), fur, 0, -0.5, 0);
      m(s, new THREE.IcosahedronGeometry(0.28, 0), shade, 0, -0.05, 0);
      m(s, new THREE.SphereGeometry(0.24, 8, 6), skin, 0, -1.1, 0.05);
      for (let k = -1; k <= 1; k++) m(s, new THREE.ConeGeometry(0.04, 0.18, 4), mat(0x2a3a4a), k * 0.1, -1.3, 0.12, Math.PI);
      return s;
    };
    return { body, arms: [arm(1), arm(-1)], jaws: [{ o: jaw, a: 0.55 }], head };
  },

  /** Dragão de Magma: escamas de rocha com fendas de lava, asas largas e pescoço serpenteante. */
  dragon() {
    const body = new THREE.Group();
    const rock = mat(0x2e1c1a);
    const scale = mat(0x4a2620);
    const lava = glow(0xff5a1a, 2.2);
    const torso = pivot(body, 0, 0.95, -0.2);
    const t = m(torso, new THREE.SphereGeometry(0.7, 12, 8), rock);
    t.scale.set(0.95, 0.85, 1.35);
    const belly = m(torso, new THREE.SphereGeometry(0.55, 10, 8), lava, 0, -0.18, 0.1);
    belly.scale.set(0.75, 0.6, 1.2);
    for (let i = 0; i < 5; i++) m(torso, new THREE.ConeGeometry(0.1, 0.3, 4), scale, 0, 0.62 - Math.abs(i - 2) * 0.04, 0.6 - i * 0.3);
    // patas
    for (const [x, z] of [[0.45, 0.5], [-0.45, 0.5], [0.45, -0.5], [-0.45, -0.5]]) {
      m(torso, new THREE.CylinderGeometry(0.14, 0.12, 0.8, 6), rock, x, -0.6, z);
      for (let k = -1; k <= 1; k++) m(torso, new THREE.ConeGeometry(0.04, 0.16, 4), mat(0x0e0806), x + k * 0.07, -1.0, z + 0.12, Math.PI / 2);
    }
    // pescoço e cabeça
    const neckBase = pivot(torso, 0, 0.35, 0.75, 0.55);
    const neck = chain(neckBase, 4, 0.28, 0.22, 0.17, rock, 'up');
    neck.forEach((g, i) => i > 0 && (g.rotation.x = -0.18));
    const head = pivot(neck[neck.length - 1], 0, 0.3, 0, -0.45);
    m(head, new THREE.BoxGeometry(0.38, 0.3, 0.5), rock, 0, 0.05, 0.1);
    m(head, new THREE.BoxGeometry(0.3, 0.16, 0.4), scale, 0, 0.05, 0.5);
    eye(head, -0.17, 0.15, 0.22, 0.05);
    eye(head, 0.17, 0.15, 0.22, 0.05);
    for (const s of [-1, 1]) {
      m(head, new THREE.ConeGeometry(0.06, 0.5, 5), mat(0x1a0f0c), s * 0.14, 0.28, -0.18, -1.0, 0, s * -0.3);
      m(head, new THREE.ConeGeometry(0.035, 0.25, 4), mat(0x1a0f0c), s * 0.2, 0.15, -0.1, -1.2, 0, s * -0.8);
    }
    const jaw = pivot(head, 0, -0.08, 0.0);
    m(jaw, new THREE.BoxGeometry(0.28, 0.1, 0.62), scale, 0, -0.04, 0.32);
    m(jaw, new THREE.BoxGeometry(0.2, 0.04, 0.5), lava, 0, 0.02, 0.32);
    teeth(jaw, 4, 0.2, 0.05, 0.6, 0.07, false);
    // asas
    const wing = (side: number) => {
      const w = pivot(torso, side * 0.4, 0.45, 0.1, 0, 0, side * 0.75);
      m(w, new THREE.CylinderGeometry(0.05, 0.07, 1.8, 5), rock, side * 0.85, 0.2, 0, 0, 0, side * -1.35);
      const shape = new THREE.Shape();
      shape.moveTo(0, 0);
      shape.lineTo(1.7, 0.4);
      shape.lineTo(1.85, -0.45);
      shape.lineTo(1.25, -0.8);
      shape.lineTo(0.7, -1.05);
      shape.lineTo(0.1, -0.7);
      shape.closePath();
      const membrane = m(w, new THREE.ShapeGeometry(shape), mat(0x7a2014, { side: THREE.DoubleSide, emissive: 0x401006, emissiveIntensity: 1 }), 0, 0, 0, 0.4, 0, 0);
      membrane.scale.x = side;
      return w;
    };
    // cauda
    const tailBase = pivot(torso, 0, 0, -0.9);
    const tail = chain(tailBase, 5, 0.35, 0.18, 0.06, rock, 'back');
    m(tail[tail.length - 1], new THREE.ConeGeometry(0.15, 0.35, 4), lava, 0, 0, -0.45, -Math.PI / 2);
    return { body, jaws: [{ o: jaw, a: 0.6 }], head, tail: [...neck, ...tail], wings: [wing(1), wing(-1)], wave: waves(tail, 'y', 0.18, 1.6, 0, 0.6) };
  },

  /** Colosso de Lava: núcleo derretido preso numa gaiola de rocha, com pedras orbitando. */
  lava() {
    const body = new THREE.Group();
    const rock = mat(0x2a1a18);
    const lava = glow(0xff6a1a, 2.4);
    const legs = (side: number) => {
      m(body, new THREE.DodecahedronGeometry(0.32, 0), rock, side * 0.4, 0.3, 0);
      m(body, new THREE.DodecahedronGeometry(0.26, 0), rock, side * 0.42, 0.75, 0);
    };
    legs(1);
    legs(-1);
    const torso = pivot(body, 0, 1.0, 0);
    m(torso, new THREE.SphereGeometry(0.55, 12, 10), lava, 0, 0.55, 0);
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2;
      const r = m(torso, new THREE.DodecahedronGeometry(0.32, 0), rock, Math.cos(a) * 0.55, 0.55 + Math.sin(i * 1.7) * 0.35, Math.sin(a) * 0.5, i, i, i);
      r.scale.set(1, 1.3, 0.7);
    }
    const head = pivot(torso, 0, 1.15, 0.05);
    m(head, new THREE.DodecahedronGeometry(0.33, 0), rock, 0, 0.15, 0);
    eye(head, -0.12, 0.17, 0.27, 0.06);
    eye(head, 0.12, 0.17, 0.27, 0.06);
    const jaw = pivot(head, 0, 0.0, 0.1);
    m(jaw, new THREE.BoxGeometry(0.34, 0.1, 0.3), rock, 0, -0.06, 0.05);
    m(jaw, new THREE.BoxGeometry(0.26, 0.04, 0.24), lava, 0, 0.0, 0.08);
    // coroa de chamas
    const flames: THREE.Object3D[] = [];
    for (let i = 0; i < 7; i++) {
      const a = (i / 7) * Math.PI * 2;
      const f = pivot(head, Math.cos(a) * 0.22, 0.38, Math.sin(a) * 0.22);
      m(f, new THREE.ConeGeometry(0.08, 0.35 + (i % 3) * 0.12, 5), glow(i % 2 ? 0xffd060 : 0xff6a1a, 2.5), 0, 0.15, 0);
      flames.push(f);
    }
    const arm = (side: number) => {
      const s = pivot(torso, side * 0.75, 0.85, 0);
      m(s, new THREE.DodecahedronGeometry(0.28, 0), rock, 0, 0, 0);
      m(s, new THREE.SphereGeometry(0.12, 6, 5), lava, 0, -0.35, 0);
      m(s, new THREE.DodecahedronGeometry(0.24, 0), rock, 0, -0.65, 0);
      m(s, new THREE.SphereGeometry(0.1, 6, 5), lava, 0, -0.92, 0);
      m(s, new THREE.DodecahedronGeometry(0.36, 0), rock, 0, -1.2, 0.05);
      return s;
    };
    const orbit = pivot(torso, 0, 0.6, 0);
    for (let i = 0; i < 5; i++) {
      const a = (i / 5) * Math.PI * 2;
      m(orbit, new THREE.DodecahedronGeometry(0.13 + (i % 2) * 0.06, 0), i % 2 ? rock : lava, Math.cos(a) * 1.5, Math.sin(i * 2) * 0.5, Math.sin(a) * 1.5);
    }
    return { body, arms: [arm(1), arm(-1)], jaws: [{ o: jaw, a: 0.45 }], head, spin: [{ o: orbit, speed: 1.1 }], wave: waves(flames, 'z', 0.2, 6, 0, 1.3) };
  },

  /** Devorador de Estrelas: água-viva cósmica translúcida com galáxias dentro e tentáculos de luz. */
  jelly() {
    const body = new THREE.Group();
    const core = pivot(body, 0, 1.6, 0);
    const bell = m(core, new THREE.SphereGeometry(0.95, 18, 12, 0, Math.PI * 2, 0, Math.PI * 0.55), glow(0xb05cff, 0.7, { transparent: true, opacity: 0.6, roughness: 0.2, side: THREE.DoubleSide }));
    bell.scale.y = 0.9;
    m(core, new THREE.TorusGeometry(0.82, 0.06, 6, 24), glow(0xff3df0, 2), 0, -0.1, 0, Math.PI / 2);
    // galáxia interna
    const inner = pivot(core, 0, 0.25, 0);
    m(inner, new THREE.IcosahedronGeometry(0.28, 1), glow(0xffffff, 1.5), 0, 0, 0);
    for (let i = 0; i < 14; i++) {
      const a = i * 0.9;
      const r = 0.15 + i * 0.03;
      m(inner, new THREE.OctahedronGeometry(0.04, 0), glow(i % 2 ? 0x7af0ff : 0xffe0ff, 3), Math.cos(a) * r, Math.sin(i) * 0.05, Math.sin(a) * r);
    }
    eye(core, -0.25, 0.2, 0.72, 0.08);
    eye(core, 0.25, 0.2, 0.72, 0.08);
    eye(core, 0, 0.42, 0.68, 0.06);
    // "boca": franja inferior que se abre
    const jaw = pivot(core, 0, -0.12, 0.6);
    m(jaw, new THREE.TorusGeometry(0.22, 0.04, 5, 12, Math.PI), glow(0xff3df0, 1.5), 0, 0, 0, 0, 0, Math.PI);
    const tentacles: Wave[] = [];
    for (let i = 0; i < 9; i++) {
      const a = (i / 9) * Math.PI * 2;
      const base = pivot(core, Math.cos(a) * 0.65, -0.12, Math.sin(a) * 0.65);
      const segs = chain(base, 6, 0.24, 0.05, 0.015, glow(i % 2 ? 0x7af0ff : 0xd06bff, 1.4, { transparent: true, opacity: 0.85 }), 'down');
      tentacles.push(...waves(segs, 'x', 0.2, 1.8, i, 0.6), ...waves(segs, 'z', 0.2, 1.4, i * 2, 0.6));
    }
    const ring = pivot(core, 0, 0, 0);
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2;
      m(ring, new THREE.OctahedronGeometry(0.08, 0), glow(0xfff6a0, 3), Math.cos(a) * 1.45, Math.sin(a * 2) * 0.25, Math.sin(a) * 1.45);
    }
    return { body, jaws: [{ o: jaw, a: 0.4 }], head: core, float: 0.35, spin: [{ o: inner, speed: 1.5 }, { o: ring, speed: -0.6 }], wave: tentacles };
  },

  /** Guardião Cristalino: construto de cristal com mãos flutuantes e auréola arcana. */
  crystal() {
    const body = new THREE.Group();
    const cry = mat(0x8a7aff, { roughness: 0.15, metalness: 0.3, emissive: 0x2a1a6a, emissiveIntensity: 0.8 });
    const pale = mat(0xd8d0ff, { roughness: 0.15, metalness: 0.3 });
    const core = pivot(body, 0, 1.4, 0);
    const torso = m(core, new THREE.OctahedronGeometry(0.6, 0), cry, 0, 0, 0);
    torso.scale.set(0.9, 1.5, 0.7);
    m(core, new THREE.OctahedronGeometry(0.2, 0), glow(0x7af0ff, 2.5), 0, 0.1, 0.38);
    // saia de cristais apontando para baixo
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2;
      const c = m(core, new THREE.ConeGeometry(0.12, 0.7, 4), i % 2 ? cry : pale, Math.cos(a) * 0.3, -0.85, Math.sin(a) * 0.25, Math.PI + Math.sin(a) * 0.2, 0, Math.cos(a) * 0.25);
      c.scale.z = 0.8;
    }
    const head = pivot(core, 0, 1.15, 0);
    const h = m(head, new THREE.OctahedronGeometry(0.3, 0), pale, 0, 0, 0);
    h.scale.y = 1.4;
    const e = m(head, new THREE.SphereGeometry(0.09, 8, 6), glow(0xffffff, 2), 0, 0.02, 0.22);
    e.name = 'Eyes';
    // "mandíbula": placa frontal do rosto que se abre
    const jaw = pivot(head, 0, -0.15, 0.1);
    m(jaw, new THREE.TetrahedronGeometry(0.15, 0), cry, 0, -0.08, 0.05);
    const halo = pivot(head, 0, 0.25, -0.1, 0.3);
    m(halo, new THREE.TorusGeometry(0.45, 0.03, 6, 6), glow(0xff3df0, 2.4), 0, 0, 0, Math.PI / 2);
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2;
      m(halo, new THREE.OctahedronGeometry(0.05, 0), glow(0xffe0ff, 3), Math.cos(a) * 0.45, 0, Math.sin(a) * 0.45);
    }
    // mãos flutuantes, presas a ombros invisíveis
    const arm = (side: number) => {
      const s = pivot(core, side * 0.65, 0.45, 0, 0, 0, side * 0.2);
      m(s, new THREE.OctahedronGeometry(0.2, 0), pale, 0, 0, 0);
      const hand = m(s, new THREE.OctahedronGeometry(0.28, 0), cry, 0, -0.85, 0.05);
      hand.scale.set(0.8, 1.3, 0.6);
      m(s, new THREE.OctahedronGeometry(0.1, 0), glow(0x7af0ff, 2), 0, -0.45, 0);
      return s;
    };
    const orbit = pivot(core, 0, 0, 0);
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2;
      const c = m(orbit, new THREE.OctahedronGeometry(0.12, 0), i % 2 ? pale : cry, Math.cos(a) * 1.3, Math.sin(a * 3) * 0.3, Math.sin(a) * 1.3);
      c.scale.y = 2;
    }
    return { body, arms: [arm(1), arm(-1)], jaws: [{ o: jaw, a: 0.5 }], head, float: 0.3, spin: [{ o: orbit, speed: 0.9 }, { o: halo, speed: 1.2 }] };
  },
};

// ---------------- animação ----------------

interface Pose {
  y: number;
  rx: number;
  ry: number;
  rz: number;
  sy: number;
  sxz: number;
  arms: number;
  jaw: number;
  head: number;
  tail: number;
  flap: number;
  wave: number;
}
const REST: Pose = { y: 0, rx: 0, ry: 0, rz: 0, sy: 1, sxz: 1, arms: 0, jaw: 0, head: 0, tail: 0, flap: 1, wave: 1 };
const smooth = (x: number) => x * x * (3 - 2 * x);

interface PlayOpts {
  once?: boolean;
  fade?: number;
  speed?: number;
  then?: string;
}

/**
 * Boss procedural com a mesma interface que a Arena usa do Actor (play, has,
 * duration, flash, tint, update...). Os nomes de clipe são traduzidos em
 * movimentos: conjurar, rugir, girar, saltar, cambalear, tombar, emergir.
 */
export class Monster {
  readonly root = new THREE.Group();
  readonly model = new THREE.Group();
  readonly height: number;
  currentName = '';
  private b: Build;
  private base = new Map<THREE.Object3D, { p: THREE.Vector3; r: THREE.Euler }>();
  private pose: Pose = { ...REST };
  private mode: Mode = 'idle';
  private dur = 1;
  private speed = 1;
  private start = 0;
  private time = 0;
  private once = false;
  private then?: string;
  private flashUntil = 0;

  constructor(kind: MonsterKind) {
    this.b = BUILDERS[kind]();
    const b = this.b;
    if (b.float) b.body.position.y += b.float;
    this.model.add(b.body);
    this.root.add(this.model);
    this.model.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (mesh.isMesh) {
        mesh.castShadow = true;
        mesh.receiveShadow = true;
      }
    });
    const parts = [b.body, ...(b.arms ?? []), ...(b.jaws ?? []).map((j) => j.o), ...(b.tail ?? []), ...(b.wings ?? []), ...(b.wave ?? []).map((w) => w.o)];
    if (b.head) parts.push(b.head);
    for (const o of parts) this.base.set(o, { p: o.position.clone(), r: o.rotation.clone() });
    const box = new THREE.Box3().setFromObject(this.model);
    this.height = box.max.y - Math.max(0, box.min.y);
  }

  has(name: string) {
    return name in CLIPS;
  }

  duration(name: string) {
    return CLIPS[name]?.[1] ?? 1;
  }

  play(name: string, opts: PlayOpts = {}) {
    const clip = CLIPS[name];
    if (!clip) return;
    if (!opts.once && this.currentName === name) return;
    [this.mode, this.dur] = clip;
    this.speed = opts.speed ?? 1;
    this.once = !!opts.once;
    this.then = opts.then;
    this.start = this.time;
    this.currentName = name;
    // Emergir começa já enterrado (sem transição a partir da pose anterior).
    if (this.mode === 'rise') this.pose = this.target(0);
  }

  update(dt: number) {
    this.time += dt;
    let p = ((this.time - this.start) * this.speed) / this.dur;
    if (this.once && p >= 1) {
      if (this.then) {
        const next = this.then;
        this.play(next);
        p = 0;
      } else p = 1;
    } else if (!this.once) p %= 1;

    const target = this.target(p);
    const k = 1 - Math.exp(-dt * 14);
    for (const key of Object.keys(REST) as (keyof Pose)[]) {
      this.pose[key] = key === 'ry' ? target.ry : this.pose[key] + (target[key] - this.pose[key]) * k;
    }
    this.apply(dt);
  }

  /** Pose-alvo do modo atual no progresso p (0..1), somada à respiração de fundo. */
  private target(p: number): Pose {
    const t = this.time;
    const s = Math.sin(Math.PI * p);
    const e = smooth(Math.min(1, p));
    const o: Pose = { ...REST };
    const float = this.b.float ?? 0;
    switch (this.mode) {
      case 'walk': {
        // passada pesada: sobe e desce, balança de um lado ao outro, braços em pêndulo
        const step = Math.sin(p * Math.PI * 2);
        o.y = (float ? 0.04 : 0.1) * Math.abs(step);
        o.rz = 0.07 * step;
        o.rx = 0.08;
        o.arms = 0.35 * step;
        o.tail = 0.3 * step;
        o.head = 0.06 * Math.abs(step);
        o.wave = 1.8;
        o.flap = 2;
        break;
      }
      case 'run': {
        // investida: inclinado para a frente, boca aberta, tudo tremendo
        const step = Math.sin(p * Math.PI * 2);
        o.y = (float ? 0.06 : 0.22) * Math.abs(step);
        o.rx = 0.32;
        o.rz = 0.05 * step;
        o.arms = 0.9 + 0.3 * step;
        o.jaw = 0.8;
        o.head = 0.2;
        o.tail = 0.6 * step;
        o.wave = 3.5;
        o.flap = 4;
        o.sy = 1 - 0.05 * Math.abs(step);
        break;
      }
      case 'roar':
        o.rx = -0.35 * s;
        o.jaw = s;
        o.arms = 0.8 * s;
        o.sxz = o.sy = 1 + 0.1 * s;
        o.head = -0.3 * s;
        o.flap = 1 + 3 * s;
        o.wave = 1 + 2 * s;
        o.tail = 0.4 * Math.sin(p * Math.PI * 6) * s;
        break;
      case 'hit':
        o.rx = -0.28 * s;
        o.head = -0.25 * s;
        o.sy = 1 - 0.07 * s;
        o.sxz = 1 + 0.05 * s;
        o.wave = 1 + 2 * s;
        break;
      case 'cast': {
        const wind = p < 0.35 ? p / 0.35 : 0;
        const rel = p < 0.35 ? 0 : Math.sin((Math.PI * (p - 0.35)) / 0.65);
        o.rx = -0.3 * wind + 0.28 * rel;
        o.arms = 1.5 * wind + 1.0 * rel;
        o.jaw = Math.max(wind, rel);
        o.head = -0.25 * wind + 0.2 * rel;
        o.tail = rel;
        o.wave = 1 + 2.5 * s;
        o.flap = 1 + 2 * s;
        o.sxz = o.sy = 1 + 0.06 * rel;
        break;
      }
      case 'shoot': {
        const k = Math.max(0, Math.sin(p * Math.PI * 8));
        o.rx = 0.12 * k * s;
        o.jaw = (0.3 + 0.7 * k) * s;
        o.arms = (0.7 + 0.4 * k) * s;
        o.head = 0.15 * k * s;
        o.tail = 0.6 * k * s;
        o.wave = 1 + 2 * s;
        break;
      }
      case 'spin':
        o.ry = Math.PI * 2 * e;
        o.arms = 1.1 * s;
        o.y = 0.15 * s;
        o.sxz = 1 + 0.06 * s;
        o.tail = 0.5 * s;
        o.wave = 1 + 3 * s;
        o.flap = 1 + 3 * s;
        break;
      case 'slam': {
        if (p < 0.12) {
          const q = p / 0.12;
          o.y = -0.12 * q;
          o.sy = 1 - 0.14 * q;
          o.sxz = 1 + 0.06 * q;
          o.arms = 0.6 * q;
        } else if (p < 0.55) {
          const q = (p - 0.12) / 0.43;
          o.y = 1.1 * Math.sin(Math.PI * q);
          o.sy = 1 + 0.08 * Math.sin(Math.PI * q);
          o.arms = 0.6 + 1.2 * Math.min(1, q * 1.5);
          o.rx = -0.25 * Math.sin(Math.PI * q * 0.5);
          o.flap = 4;
        } else {
          const q = (p - 0.55) / 0.45;
          const sq = Math.sin(Math.PI * Math.min(1, q * 2.5));
          o.sy = 1 - 0.22 * sq;
          o.sxz = 1 + 0.14 * sq;
          o.arms = 1.8 * Math.max(0, 1 - q * 3) - 0.2 * sq;
          o.rx = 0.3 * (1 - q);
          o.jaw = 1 - q;
          o.tail = 1 - q;
        }
        break;
      }
      case 'death':
        if (float) {
          o.y = -float * e;
          o.rz = 0.5 * e;
          o.rx = 0.4 * e;
        } else {
          o.rz = 1.45 * e;
          o.y = -0.1 * e;
        }
        o.y -= this.height * 0.12 * Math.max(0, (p - 0.7) / 0.3);
        o.arms = -0.2;
        o.jaw = 0.8;
        o.head = 0.4 * e;
        o.wave = 0.2;
        o.flap = 0.2;
        break;
      case 'rise':
        o.y = -this.height * 1.05 * (1 - e);
        o.rx = 0.06 * Math.sin(t * 30) * (1 - p);
        o.jaw = s;
        o.arms = 1.3 * s;
        o.wave = 3;
        break;
    }
    // respiração de fundo (some ao morrer)
    const life = this.mode === 'death' ? 1 - e : 1;
    o.y += 0.05 * Math.sin(1.7 * t) * life * (float ? 2 : 1);
    o.sy *= 1 + 0.02 * Math.sin(1.7 * t + 1) * life;
    o.arms += 0.08 * Math.sin(1.3 * t) * life;
    o.jaw += 0.08 * (0.5 + 0.5 * Math.sin(2.1 * t)) * life;
    o.head += 0.05 * Math.sin(1.5 * t) * life;
    return o;
  }

  private reset(o: THREE.Object3D) {
    const b = this.base.get(o)!;
    o.position.copy(b.p);
    o.rotation.copy(b.r);
  }

  private apply(dt: number) {
    const { b, pose: q, time: t } = this;
    const dying = this.mode === 'death';

    this.reset(b.body);
    b.body.position.y += q.y;
    b.body.rotation.x += q.rx;
    b.body.rotation.y += q.ry;
    b.body.rotation.z += q.rz;
    b.body.scale.set(q.sxz, q.sy, q.sxz);

    b.arms?.forEach((a, i) => {
      this.reset(a);
      a.rotation.x -= q.arms * 1.1;
      a.rotation.z += (i === 0 ? 1 : -1) * q.arms * 0.25;
    });
    for (const j of b.jaws ?? []) {
      this.reset(j.o);
      j.o.rotation.x += j.a * Math.max(0, q.jaw);
    }
    if (b.head) {
      this.reset(b.head);
      b.head.rotation.x += q.head;
    }
    b.tail?.forEach((s, i) => {
      this.reset(s);
      s.rotation.y += 0.12 * Math.sin(1.2 * t + i * 0.6) * (dying ? 0 : 1);
      s.rotation.x += 0.18 * q.tail;
    });
    b.wings?.forEach((w, i) => {
      this.reset(w);
      const amp = 0.18 * q.flap;
      w.rotation.z += (i === 0 ? 1 : -1) * amp * Math.sin(t * (2 + q.flap));
    });
    // Ondulação (tentáculos, patas, raízes). Segmentos que também são cauda já
    // receberam a pose acima: a onda só se soma a ela.
    const fresh = new Set((b.wave ?? []).map((w) => w.o).filter((o) => !b.tail?.includes(o)));
    for (const o of fresh) this.reset(o);
    for (const w of b.wave ?? []) w.o.rotation[w.axis] += w.amp * q.wave * Math.sin(t * w.speed + w.phase);
    for (const s of b.spin ?? []) s.o.rotation.y += dt * s.speed * (dying ? 0.2 : 1);
  }

  /** Multiplica a cor dos materiais. */
  tint(color: THREE.ColorRepresentation, amount = 0.45) {
    const c = new THREE.Color(color);
    this.model.traverse((o) => {
      const m = (o as THREE.Mesh).material as THREE.MeshStandardMaterial | undefined;
      if (m?.color) m.color.lerp(c, amount);
    });
  }

  /** Brilho rápido (golpe recebido). Volta sempre à cor original, mesmo com golpes sobrepostos. */
  flash(color: THREE.ColorRepresentation, seconds = 0.12) {
    const c = new THREE.Color(color);
    this.flashUntil = Math.max(this.flashUntil, performance.now() + seconds * 1000);
    this.model.traverse((o) => {
      const m = (o as THREE.Mesh).material as THREE.MeshStandardMaterial | undefined;
      if (!m?.emissive) return;
      m.userData.baseEmissive ??= m.emissive.clone();
      m.emissive.copy(c);
    });
    setTimeout(() => {
      if (performance.now() < this.flashUntil - 5) return;
      this.model.traverse((o) => {
        const m = (o as THREE.Mesh).material as THREE.MeshStandardMaterial | undefined;
        if (m?.userData.baseEmissive) m.emissive.copy(m.userData.baseEmissive);
      });
    }, seconds * 1000);
  }

  dispose() {
    this.root.removeFromParent();
    this.root.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      mesh.geometry.dispose();
      (Array.isArray(mesh.material) ? mesh.material : [mesh.material]).forEach((x) => x.dispose());
    });
  }
}
