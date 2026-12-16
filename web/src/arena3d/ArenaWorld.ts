import * as THREE from 'three';
import { CSS2DObject, CSS2DRenderer } from 'three/addons/renderers/CSS2DRenderer.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import type { AgentStatus, Provider } from '../../../daemon/src/types.ts';
import type { HeroClass } from '../classes.ts';
import { fmtTokens, levelInfo } from '../levels.ts';
import { Actor, HERO_RIGS, type HeroRig } from './actor.ts';
import { Fx, PARTICLE_SCALE, Particles, floatText } from './effects.ts';
import { Monster } from './monsters.ts';
import { NavGrid } from './nav.ts';
import { CURRENCY, RARITY, mergeStatic, dangerCircle, dangerLine, flagstoneTexture, lootDrop, lootName, makeObstacle, rollRarity, tent, waystone, type Obstacle, type Rarity } from './props.ts';
import { ELEMENTS, FIELD, biomeFor, inField, iso, rng, seedOf, type Biome } from './realms.ts';

export interface ArenaHero {
  id: string;
  provider: Provider;
  title: string;
  role?: string;
  status: AgentStatus;
  tools: number;
  errors: number;
  lastTool?: string;
  isLeader: boolean;
  cls: HeroClass;
  /** Nível do personagem (fornecedor + papel), calculado pelos tokens de todo o histórico. */
  level: number;
  /** XP (tokens novos) desta sessão: cada aumento vira dano no boss. */
  xp: number;
  /** Mana = fração livre da janela de contexto (1 = vazia, 0 = cheia). null quando não se sabe. */
  mana: number | null;
}

export interface ArenaData {
  realmKey: string;
  realmLabel: string;
  /** XP de todo o histórico do projeto: define nível e vida do boss. null enquanto o histórico carrega. */
  realmXp: number | null;
  heroes: ArenaHero[];
  selectedId: string | null;
}

export interface ArenaBridge {
  onSelect: (id: string | null) => void;
}

const PROVIDER_RING: Record<Provider, number> = { claude: 0xe8845c, codex: 0x7aa2f7, cursor: 0xc084fc };
const ROLE_TINTS = [0x4fbf8f, 0xe0b84a, 0xe86a8c, 0x5fc6e8, 0xb7d36a, 0xf08a4b, 0xa58cf0, 0x7fd1c1];

// ---------------- mapa (visão isométrica: u para a direita da tela, v para o fundo) ----------------
const ARENA_C = iso(5, 0.5);
const ARENA_R = 8.3;
/** Até onde o boss passeia a partir do centro da arena. */
const BOSS_ROAM = 4.6;
const CAMP = iso(-9, -1.8);
const WAYSTONE = iso(-6.5, 5);
const TENT = iso(-15, 4.6);
/** Onde os heróis surgem (novos, ou chegando por portal a um reino novo). */
const PORTAL = iso(-12.5, -5);

/** Escala dos heróis: pequenos num campo grande, como num ARPG isométrico. */
const HERO_SCALE = 0.62;
const HERO_R = 0.32;
const BOSS_R = 1.0;
const BOSS_SCALE = 1.6;
const RUN_SPEED = 3.6;
const STRAFE_SPEED = 2.1;
const CHARGE_SPEED = 13;

/** A câmera olha do canto +x +z, de cima (≈ 45°), sempre na mesma orientação. */
const ISO_DIR = new THREE.Vector3(1, 1.38, 1).normalize();
const CAM_DIST = 60;
const ELEV = Math.asin(ISO_DIR.y);

/**
 * Bloom padrão [força, limiar]. O limiar fica acima do chão e dos heróis iluminados
 * (até ~1 de luminância linear) para que só efeitos e materiais emissivos brilhem.
 */
const BLOOM: [number, number] = [0.55, 1.05];

type Pose = 'standing' | 'sitting' | 'lying';

/** Efeitos de status deixados pelos ataques elementais dos bosses. */
type Ailment = 'burn' | 'poison' | 'freeze' | 'root' | 'blind' | 'curse' | 'stun';

/** Chance de rolar para fora de uma área de perigo, por classe. */
const DODGE: Record<HeroClass, number> = { assassin: 0.85, archer: 0.65, mage: 0.45, necromancer: 0.4, paladin: 0.25, warrior: 0.2 };

interface Hero {
  data: ArenaHero;
  rig: HeroRig;
  actor: Actor;
  scale: number;
  hit: THREE.Mesh;
  ring: THREE.Mesh;
  tag: CSS2DObject;
  tagEl: HTMLDivElement;
  nameEl: HTMLSpanElement;
  levelEl: HTMLSpanElement;
  manaEl: HTMLElement;
  bubble?: CSS2DObject;
  /** Destino conforme o status (no combate, a posição em volta do boss). */
  target: THREE.Vector3;
  /** Destino temporário (pegar saque) que passa na frente do status. */
  override?: { pos: THREE.Vector3; onArrive: () => void };
  path: THREE.Vector3[];
  pathGoal: THREE.Vector3;
  repathAt: number;
  facing: number;
  pose: Pose;
  moving: boolean;
  /** Enquanto now < lockUntil o herói está ocupado (animação de transição ou ataque). */
  lockUntil: number;
  stunUntil: number;
  /** Depois de rolar para fora de um perigo, não volta para lá antes disto. */
  holdUntil: number;
  /** Ângulo em volta do boss na formação de combate e quando reposicionar (kiting). */
  slotAngle: number;
  repositionAt: number;
  nextAttack: number;
  pending: number;
  dmgQueue: number[];
  nextGasp: number;
  nextZ: number;
  hovered: boolean;
  ailment?: { kind: Ailment; until: number; fx?: THREE.Object3D };
  lootQueue: Loot[];
}

interface Loot {
  group: THREE.Group;
  label: CSS2DObject;
  name: string;
  rarity: Rarity;
  pos: THREE.Vector3;
  landed: boolean;
  /** Moedas caem no meio da luta e qualquer herói que passa por cima recolhe. */
  currency: boolean;
  claimed: boolean;
  expires: number;
}

type BossMode = 'idle' | 'walk' | 'windup' | 'charge';

export class ArenaWorld {
  private bridge: ArenaBridge;
  private host: HTMLElement;
  private renderer: THREE.WebGLRenderer;
  private labels: CSS2DRenderer;
  private composer: EffectComposer;
  private bloom: UnrealBloomPass;
  private scene = new THREE.Scene();
  private camera = new THREE.OrthographicCamera(-10, 10, 10, -10, 1, 200);
  private cameraBase = new THREE.Vector3();
  private camRight = new THREE.Vector3();
  private camUp = new THREE.Vector3();
  private camForward = new THREE.Vector3();
  private camFocus = ARENA_C.clone().lerp(CAMP, 0.5);
  private camView = 22;
  private autoFocus = new THREE.Vector3();
  private userZoom = 1;
  private pan = new THREE.Vector3();
  private lastInteract = -100;
  private drag?: { x: number; y: number; ground: THREE.Vector3; pan: THREE.Vector3; moved: boolean };
  private aspect = 1;
  private clock = new THREE.Clock();
  private now = 0;
  private timers: { at: number; fn: () => void }[] = [];
  private fx: Fx;
  private weather: Particles;
  private stage = new THREE.Group();
  private stageLights: THREE.PointLight[] = [];
  private hemi = new THREE.HemisphereLight();
  private sun = new THREE.DirectionalLight();
  private campLight = new THREE.PointLight(0xff9a4a, 25, 9, 1.5);
  private heroes = new Map<string, Hero>();
  private boss?: Monster;
  private bossEyes = new THREE.PointLight(0xffffff, 0, 6);
  private bossHitCooldown = 0;
  private bossNextAttack = 0;
  private bossNextMove = 0;
  private bossBusyUntil = 0;
  private bossMode: BossMode = 'idle';
  private bossPath: THREE.Vector3[] = [];
  private bossFacing = -Math.PI / 2;
  private bossSpeed = 1.6;
  private charge?: { to: THREE.Vector3; dir: THREE.Vector3; hit: Set<string> };
  private enraged = false;
  private bossDown = false;
  private biome!: Biome;
  private data_?: ArenaData;
  private realmKey = '';
  private realmXp: number | null = null;
  private progressSeen = false;
  private obstacles: Obstacle[] = [];
  /** Braseiros na borda da arena: iluminam a luta e não quebram. */
  private braziers: { at: THREE.Vector3; color: number }[] = [];
  private fixedCircles: { x: number; z: number; r: number }[] = [];
  private navHero = new NavGrid(-21, 18, -19, 21);
  private navBoss = new NavGrid(-21, 18, -19, 21);
  private loot: Loot[] = [];
  private waystone?: THREE.Group;
  private hud: {
    root: HTMLDivElement;
    boss: HTMLDivElement;
    bar: HTMLElement;
    name: HTMLElement;
    element: HTMLElement;
    hp: HTMLElement;
    title: HTMLElement;
    banner: HTMLDivElement;
    fade: HTMLDivElement;
    map: HTMLCanvasElement;
  };
  private mapNext = 0;
  private raycaster = new THREE.Raycaster();
  private pointer = new THREE.Vector2();
  private groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  private resizeObserver: ResizeObserver;
  /** Resolução adaptativa: cai quando o quadro passa de ~25 ms e volta quando sobra folga. */
  private pixelRatio = 1;
  private maxPixelRatio = 1;
  private perf = { time: 0, frames: 0 };

  constructor(host: HTMLElement, bridge: ArenaBridge) {
    this.host = host;
    this.bridge = bridge;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.maxPixelRatio = Math.min(window.devicePixelRatio || 1, 1.25);
    this.pixelRatio = this.maxPixelRatio;
    this.renderer.setPixelRatio(this.pixelRatio);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    host.appendChild(this.renderer.domElement);

    this.labels = new CSS2DRenderer();
    this.labels.domElement.className = 'a3-labels';
    host.appendChild(this.labels.domElement);

    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.bloom = new UnrealBloomPass(new THREE.Vector2(512, 512), 0.55, 0.55, BLOOM[1]);
    this.composer.addPass(this.bloom);
    this.composer.addPass(new OutputPass());

    // Orientação fixa da câmera: depois disso ela só se desloca (segue a luta).
    this.camera.position.copy(ISO_DIR).multiplyScalar(CAM_DIST);
    this.camera.lookAt(0, 0, 0);
    this.camera.updateMatrixWorld();
    this.camRight.setFromMatrixColumn(this.camera.matrixWorld, 0);
    this.camUp.setFromMatrixColumn(this.camera.matrixWorld, 1);
    this.camera.getWorldDirection(this.camForward);

    this.scene.add(this.hemi, this.sun, this.sun.target, this.campLight, this.stage, this.bossEyes);
    this.sun.castShadow = true;
    // a sombra cobre só o que está na tela (ver applyCamera): mapa menor com a mesma nitidez
    this.sun.shadow.mapSize.set(1024, 1024);
    Object.assign(this.sun.shadow.camera, { near: 1, far: 80 });
    this.sun.shadow.bias = -0.0004;
    this.sun.shadow.normalBias = 0.03;
    this.campLight.position.set(CAMP.x, 1.1, CAMP.z);

    this.fx = new Fx(this.scene);
    this.weather = new Particles(1500, true);
    this.scene.add(this.weather.points);

    this.hud = this.buildHud();
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(host);
    this.resize();

    const canvas = this.renderer.domElement;
    canvas.addEventListener('pointerdown', this.onPointerDown);
    canvas.addEventListener('pointermove', this.onPointerMove);
    canvas.addEventListener('pointerup', this.onPointerUp);
    canvas.addEventListener('pointerleave', this.onPointerLeave);
    canvas.addEventListener('wheel', this.onWheel, { passive: false });
    canvas.addEventListener('dblclick', this.onDblClick);
    this.hud.map.addEventListener('pointerdown', this.onMapClick);
    this.renderer.setAnimationLoop(() => this.frame());
  }

  // ---------------- API usada pelo React ----------------

  setData(data: ArenaData) {
    this.data_ = data;
    this.apply();
  }

  dispose() {
    this.renderer.setAnimationLoop(null);
    this.resizeObserver.disconnect();
    for (const h of this.heroes.values()) h.actor.dispose();
    for (const l of this.loot) l.label.element.remove();
    this.boss?.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
    this.labels.domElement.remove();
    this.hud.root.remove();
  }

  // ---------------- laço principal ----------------

  private frame() {
    const raw = this.clock.getDelta();
    const dt = Math.min(0.05, raw);
    this.now += dt;
    this.adaptQuality(raw);
    const due = this.timers.filter((t) => t.at <= this.now);
    this.timers = this.timers.filter((t) => t.at > this.now);
    for (const t of due) t.fn();

    for (const h of this.heroes.values()) this.updateHero(h, dt);
    this.separate();
    this.cullHeroes();
    this.boss?.update(dt);
    this.updateBoss(dt);
    this.updateObstacles();
    this.updateLoot(dt);
    this.biome?.weather(this.weather, dt, this.now);
    this.weather.update(dt);
    this.updateCamera(dt);
    this.fx.update(dt, this.camera, this.cameraBase);
    this.animateStage(dt);

    for (const b of this.braziers) {
      if (Math.random() < dt * 25) this.fx.sparks.emit(b.at.clone().setY(1.35), { color: [b.color, 0xffe066], count: 1, speed: 0.7, dir: new THREE.Vector3(0, 1.8, 0), spread: 0.25, life: 0.6, size: 0.35, area: new THREE.Vector3(0.12, 0, 0.12) });
    }
    // fogueira: chama, brasas e luz tremulando
    this.campLight.intensity = 22 + Math.sin(this.now * 17) * 3 + Math.random() * 4;
    if (Math.random() < dt * 60) this.fx.sparks.emit(new THREE.Vector3(CAMP.x, 0.35, CAMP.z), { color: [0xffe066, 0xff9a3c, 0xff5a1f], count: 2, speed: 0.6, dir: new THREE.Vector3(0, 2.2, 0), spread: 0.25, life: 0.7, size: 0.45, area: new THREE.Vector3(0.18, 0, 0.18) });

    if (this.now > this.mapNext) {
      this.mapNext = this.now + 1 / 15;
      this.drawMinimap();
    }
    this.composer.render();
    this.labels.render(this.scene, this.camera);
  }

  /**
   * Esconde os heróis fora da tela. Os modelos animados não têm descarte automático
   * (a caixa do bind pose não acompanha a animação), então sem isso cada herói é
   * desenhado duas vezes por quadro (cena e sombra) mesmo longe da câmera.
   */
  private cullHeroes() {
    const fx = this.camFocus.dot(this.camRight);
    const fy = this.camFocus.dot(this.camUp);
    const halfH = this.camView / 2 + 2.5;
    const halfW = (this.camView / 2) * this.aspect + 2;
    for (const h of this.heroes.values()) {
      const p = h.actor.root.position;
      h.actor.root.visible = Math.abs(p.dot(this.camRight) - fx) < halfW && Math.abs(p.dot(this.camUp) - fy) < halfH;
    }
  }

  /** Ajusta a resolução pelo tempo médio de quadro (a cada 2 s). */
  private adaptQuality(raw: number) {
    if (document.hidden || raw > 0.5) return;
    this.perf.time += raw;
    this.perf.frames++;
    if (this.perf.time < 2) return;
    const avg = this.perf.time / this.perf.frames;
    this.perf = { time: 0, frames: 0 };
    let pr = this.pixelRatio;
    if (avg > 1 / 40 && pr > 0.6) pr = Math.max(0.6, pr - 0.15);
    else if (avg < 1 / 55 && pr < this.maxPixelRatio) pr = Math.min(this.maxPixelRatio, pr + 0.1);
    if (pr !== this.pixelRatio) {
      this.pixelRatio = pr;
      this.renderer.setPixelRatio(pr);
      this.composer.setPixelRatio(pr);
      this.resize();
    }
  }

  private after(seconds: number, fn: () => void) {
    this.timers.push({ at: this.now + seconds, fn });
  }

  private resize() {
    const w = Math.max(1, this.host.clientWidth);
    const h = Math.max(1, this.host.clientHeight);
    this.renderer.setSize(w, h);
    this.labels.setSize(w, h);
    this.composer.setSize(w, h);
    // o bloom é borrado de qualquer jeito: meia resolução basta
    this.bloom.resolution.set(Math.ceil(w / 2), Math.ceil(h / 2));
    this.aspect = w / h;
    this.applyCamera();
  }

  // ---------------- câmera isométrica ----------------

  /** Enquadra a ação: o boss, quem luta e quem espera; ociosos e encerrados só se não houver mais ninguém. */
  private updateCamera(dt: number) {
    const pts: THREE.Vector3[] = [];
    if (this.boss) pts.push(this.boss.root.position);
    const active = [...this.heroes.values()].filter((h) => h.data.status === 'working' || h.data.status === 'waiting');
    for (const h of active) pts.push(h.actor.root.position);
    if (!active.length) for (const h of this.heroes.values()) if (h.data.status === 'idle') pts.push(h.actor.root.position);
    if (pts.length < 2) pts.push(CAMP);

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const p of pts) {
      const x = p.dot(this.camRight);
      const y = p.dot(this.camUp);
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2 + 0.6;
    const fit = Math.max(maxY - minY + 6, (maxX - minX + 7) / this.aspect);
    const view = THREE.MathUtils.clamp(fit, 12, 30) * this.userZoom;
    // ponto do chão cuja projeção é (cx, cy)
    const f = this.camRight.clone().multiplyScalar(cx).addScaledVector(this.camUp, cy);
    f.addScaledVector(this.camForward, -f.y / this.camForward.y);
    this.autoFocus.copy(f);

    // o deslocamento manual (arrastar) volta devagar ao automático depois de um tempo parado
    if (this.now - this.lastInteract > 12 && !this.drag) this.pan.multiplyScalar(Math.exp(-dt * 0.7));
    const goal = f.add(this.pan);
    const k = 1 - Math.exp(-dt * (this.drag ? 30 : 2.2));
    this.camFocus.lerp(goal, k);
    this.camView += (THREE.MathUtils.clamp(view, 6, 40) - this.camView) * (1 - Math.exp(-dt * 2.5));
    this.applyCamera();
  }

  private applyCamera() {
    const halfH = this.camView / 2;
    const halfW = halfH * this.aspect;
    Object.assign(this.camera, { left: -halfW, right: halfW, top: halfH, bottom: -halfH });
    this.camera.updateProjectionMatrix();
    this.cameraBase.copy(this.camFocus).addScaledVector(ISO_DIR, CAM_DIST);
    this.camera.position.copy(this.cameraBase);
    // a sombra acompanha o que está na tela
    this.sun.position.copy(this.camFocus).add(new THREE.Vector3(-14, 26, 9));
    this.sun.target.position.copy(this.camFocus);
    const ext = (this.camView * Math.max(1, this.aspect)) / 2 + 3;
    const sc = this.sun.shadow.camera;
    if (Math.abs(sc.right - ext) > 0.5) {
      Object.assign(sc, { left: -ext, right: ext, top: ext, bottom: -ext });
      sc.updateProjectionMatrix();
    }
    // partículas (pontos) em pixels por unidade de mundo
    const px = (this.host.clientHeight / this.camView) * this.pixelRatio;
    PARTICLE_SCALE.value = px * 0.32;
  }

  // ---------------- dados ----------------

  private apply() {
    const d = this.data_;
    if (!d) return;
    if (d.realmKey !== this.realmKey) {
      this.realmKey = d.realmKey;
      this.realmXp = d.realmXp;
      this.buildStage(false);
    } else if (d.realmXp !== null && d.realmXp !== this.realmXp) {
      const before = this.realmXp;
      this.realmXp = d.realmXp;
      // O projeto subiu de nível: o boss atual foi derrotado.
      const up = before !== null && levelInfo(d.realmXp).level > levelInfo(before).level;
      if (up && !this.bossDown) this.defeatBoss();
      else if (before === null && this.currentBiome() !== this.biome) this.buildStage(true);
      else if (!this.bossDown) this.drawBoss();
    }
    this.syncHeroes(d);
    this.progressSeen = d.realmXp !== null;
  }

  private currentBiome() {
    return biomeFor(this.realmKey, this.bossInfo().level || undefined);
  }

  /** Nível e vida do boss: vida = XP que falta para o projeto subir de nível. */
  bossInfo() {
    if (this.realmXp === null) return { level: 0, pct: 1, remaining: 0, max: 0 };
    const li = levelInfo(this.realmXp);
    const max = li.to - li.from;
    const remaining = li.to - this.realmXp;
    return { level: li.level, pct: remaining / max, remaining, max };
  }

  // ---------------- cenário ----------------

  private buildStage(keepHeroes: boolean, rise = false) {
    this.stage.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.geometry) m.geometry.dispose();
      if (m.material) (Array.isArray(m.material) ? m.material : [m.material]).forEach((x) => x.dispose());
    });
    this.stage.clear();
    for (const l of this.stageLights) l.dispose();
    this.stageLights = [];
    this.clearLoot();
    if (!keepHeroes) {
      for (const h of this.heroes.values()) this.removeHero(h);
      this.heroes.clear();
    }
    this.biome = this.currentBiome();
    const b = this.biome;
    const r = rng(seedOf(`${this.realmKey}#${b.id}#${this.bossInfo().level}`));

    this.scene.background = new THREE.Color(b.fog);
    this.scene.fog = new THREE.Fog(b.fog, CAM_DIST + 4, CAM_DIST + 46);
    this.hemi.color.set(b.hemi[0]);
    this.hemi.groundColor.set(b.hemi[1]);
    const dark = b.id === 'dungeon' || b.id === 'astral' || b.id === 'volcano';
    this.hemi.intensity = Math.max(dark ? 1.5 : 1, b.hemi[2] * 1.4);
    this.sun.color.set(b.sun[0]);
    this.sun.intensity = dark ? Math.max(1.1, b.sun[1]) : b.sun[1];
    this.renderer.toneMappingExposure = b.exposure ?? 1.05;
    [this.bloom.strength, this.bloom.threshold] = b.bloom ?? BLOOM;

    const ground = new THREE.Mesh(new THREE.CircleGeometry(90, 48), new THREE.MeshStandardMaterial({ color: b.ground, roughness: 1 }));
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    this.stage.add(ground);

    // arena de lajotas com meio-fio de pedra
    const tex = flagstoneTexture(r);
    tex.repeat.set(4, 4);
    tex.rotation = Math.PI / 4;
    const arena = new THREE.Mesh(
      new THREE.CircleGeometry(ARENA_R, 64),
      new THREE.MeshStandardMaterial({ color: new THREE.Color(b.arena).multiplyScalar(1.25), map: tex, roughness: 1, polygonOffset: true, polygonOffsetFactor: -1 }),
    );
    arena.rotation.x = -Math.PI / 2;
    arena.position.set(ARENA_C.x, 0.01, ARENA_C.z);
    arena.receiveShadow = true;
    this.stage.add(arena);
    const curbMat = new THREE.MeshStandardMaterial({ color: new THREE.Color(b.arena).multiplyScalar(0.7), flatShading: true });
    for (let i = 0; i < 44; i++) {
      if (r() < 0.18) continue;
      const a = (i / 44) * Math.PI * 2;
      const c = new THREE.Mesh(new THREE.BoxGeometry(1.05, 0.16 + r() * 0.12, 0.42), curbMat);
      c.position.set(ARENA_C.x + Math.cos(a) * (ARENA_R + 0.1), 0.08, ARENA_C.z + Math.sin(a) * (ARENA_R + 0.1));
      c.rotation.y = -a + Math.PI / 2;
      c.receiveShadow = c.castShadow = true;
      this.stage.add(c);
    }
    // círculo rúnico no centro, onde o boss nasce
    const sigil = new THREE.Mesh(
      new THREE.RingGeometry(1.9, 2.05, 6),
      new THREE.MeshBasicMaterial({ color: b.boss.eyes, transparent: true, opacity: 0.35, toneMapped: false, side: THREE.DoubleSide }),
    );
    sigil.rotation.x = -Math.PI / 2;
    sigil.position.set(ARENA_C.x, 0.03, ARENA_C.z);
    this.stage.add(sigil);

    b.build(this.stage, rng(seedOf(this.realmKey + b.id)), this.stageLights);
    // Decoração fora do campo não projeta sombra: é a maior parte dos objetos do passe de sombra.
    for (const o of this.stage.children) if (!inField(o.position.x, o.position.z, 2)) o.traverse((m) => (m.castShadow = false));

    // acampamento: fogueira, troncos para sentar, barraca e pedra de aprovação
    const logMat = new THREE.MeshStandardMaterial({ color: 0x6b4226, flatShading: true });
    for (const a of [0.4, -0.4, 1.6]) {
      const log = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.09, 0.9, 6), logMat);
      log.rotation.set(Math.PI / 2, 0, a);
      log.position.set(CAMP.x, 0.1, CAMP.z);
      log.castShadow = true;
      this.stage.add(log);
    }
    const stoneMat = new THREE.MeshStandardMaterial({ color: 0x7d7f86, flatShading: true });
    for (let i = 0; i < 9; i++) {
      const a = (i / 9) * Math.PI * 2;
      const s = new THREE.Mesh(new THREE.DodecahedronGeometry(0.16, 0), stoneMat);
      s.position.set(CAMP.x + Math.cos(a) * 0.6, 0.08, CAMP.z + Math.sin(a) * 0.6);
      this.stage.add(s);
    }
    const t = tent(b.id === 'ice' ? 0x4a6a9a : b.id === 'desert' ? 0xc97a3a : 0x9a4a3a);
    t.position.copy(TENT);
    t.rotation.y = Math.PI / 4 + 0.3;
    this.stage.add(t);
    this.waystone = waystone();
    this.waystone.position.copy(WAYSTONE);
    this.stage.add(this.waystone);

    this.buildBraziers();
    mergeStatic(this.stage);
    this.buildObstacles(r);
    this.buildBoss(rise);
    this.hud.title.textContent = `${b.icon}  ${b.name}  ·  ${this.data_?.realmLabel ?? ''}`;
    this.bossNextAttack = this.now + 4;
    this.bossNextMove = this.now + 2.5;
    if (keepHeroes) this.layout();
  }

  /** Braseiros acesos em volta da arena (na visão de cima as tochas do cenário ficam longe). */
  private buildBraziers() {
    const id = this.biome.id;
    const color = id === 'ice' ? 0x9fe8ff : id === 'astral' ? 0xc08aff : id === 'forest' ? 0xffc46a : 0xff9a3c;
    const stone = new THREE.MeshStandardMaterial({ color: 0x5a5560, flatShading: true });
    const flame = new THREE.MeshBasicMaterial({ color, toneMapped: false });
    this.braziers = [];
    this.fixedCircles = [];
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2 + Math.PI / 6;
      const at = new THREE.Vector3(ARENA_C.x + Math.cos(a) * (ARENA_R - 0.1), 0, ARENA_C.z + Math.sin(a) * (ARENA_R - 0.1));
      const g = new THREE.Group();
      g.position.copy(at);
      const base = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.26, 0.9, 6), stone);
      base.position.y = 0.45;
      const bowl = new THREE.Mesh(new THREE.CylinderGeometry(0.38, 0.22, 0.28, 8), stone);
      bowl.position.y = 1.0;
      const coal = new THREE.Mesh(new THREE.ConeGeometry(0.22, 0.35, 6), flame);
      coal.position.y = 1.25;
      for (const m of [base, bowl]) m.castShadow = m.receiveShadow = true;
      g.add(base, bowl, coal);
      this.stage.add(g);
      this.braziers.push({ at, color });
      this.fixedCircles.push({ x: at.x, z: at.z, r: 0.35 });
    }
  }

  /** Obstáculos sorteados por reino e nível: um anel deles dentro da arena e alguns no caminho do acampamento. */
  private buildObstacles(r: () => number) {
    this.obstacles = [];
    const keepOut = [
      { p: ARENA_C, r: 3.6 },
      { p: CAMP, r: 3.6 },
      { p: WAYSTONE, r: 3.4 },
      { p: TENT, r: 3.2 },
      { p: iso(-15, 0), r: 3.2 }, // camas dos encerrados
      { p: PORTAL, r: 2.4 },
    ];
    const ok = (x: number, z: number, rad: number) =>
      inField(x, z, -1.6) &&
      keepOut.every((k) => Math.hypot(x - k.p.x, z - k.p.z) > k.r + rad) &&
      this.obstacles.every((o) => Math.hypot(x - o.x, z - o.z) > o.r + rad + 2.1) &&
      this.fixedCircles.every((c) => Math.hypot(x - c.x, z - c.z) > c.r + rad + 1.4);
    const place = (n: number, pick: () => [number, number]) => {
      for (let tries = 0, placed = 0; placed < n && tries < 80; tries++) {
        const [x, z] = pick();
        const o = makeObstacle(this.biome.id, x, z, r);
        if (!ok(x, z, o.r)) continue;
        o.mesh.traverse((m) => {
          const mesh = m as THREE.Mesh;
          if (mesh.isMesh) mesh.castShadow = mesh.receiveShadow = true;
        });
        this.stage.add(o.mesh);
        this.obstacles.push(o);
        placed++;
      }
    };
    place(6 + Math.floor(r() * 3), () => {
      const a = r() * Math.PI * 2;
      const d = 3.9 + r() * 3.6;
      return [ARENA_C.x + Math.cos(a) * d, ARENA_C.z + Math.sin(a) * d];
    });
    place(3 + Math.floor(r() * 2), () => {
      const p = iso(-4.5 + r() * 5, -6 + r() * 13);
      return [p.x, p.z];
    });
    place(2, () => {
      const p = iso(-17 + r() * 8, -7 + r() * 15);
      return [p.x, p.z];
    });
    this.rebuildNav();
  }

  private rebuildNav() {
    const circles = [...this.fixedCircles, ...this.obstacles.filter((o) => o.alive).flatMap((o) => o.circles)];
    this.navHero.rebuild(circles, HERO_R, (x, z) => inField(x, z, -0.4));
    const inArena = (x: number, z: number) => Math.hypot(x - ARENA_C.x, z - ARENA_C.z) < ARENA_R - 0.6;
    this.navBoss.rebuild(circles, BOSS_R * 0.85, inArena);
  }

  /** O boss esmaga um obstáculo; ele se ergue de novo um tempo depois. */
  private smash(o: Obstacle) {
    if (!o.alive) return;
    o.alive = false;
    o.respawnAt = this.now + 18 + Math.random() * 12;
    const at = new THREE.Vector3(o.x, 0.8, o.z);
    this.fx.burst(at, [o.color, 0xffffff, o.color], 50, 6);
    this.fx.smoke.emit(at.clone().setY(0.4), { color: [0x8a8070, 0x6a6258], count: 20, speed: 1.6, spread: 1, life: 1.2, size: 1.2, area: new THREE.Vector3(o.r, 0.3, o.r), shrink: false });
    this.fx.quake(0.25);
    floatText(this.scene, at.clone().setY(2.2), 'CRASH!', 'is-crash');
    const mesh = o.mesh;
    this.tween(0.3, (t) => mesh.scale.set(1 + t * 0.2, 1 - t * 0.95, 1 + t * 0.2), () => (mesh.visible = false));
    this.rebuildNav();
  }

  private updateObstacles() {
    for (const o of this.obstacles) {
      if (o.alive || this.now < o.respawnAt) continue;
      // só se ergue sem ninguém em cima
      const busy = [...this.heroes.values()].some((h) => Math.hypot(h.actor.root.position.x - o.x, h.actor.root.position.z - o.z) < o.r + 0.8);
      const bp = this.boss?.root.position;
      if (busy || (bp && Math.hypot(bp.x - o.x, bp.z - o.z) < o.r + BOSS_R + 0.5)) {
        o.respawnAt = this.now + 2;
        continue;
      }
      o.alive = true;
      const mesh = o.mesh;
      mesh.visible = true;
      this.fx.smoke.emit(new THREE.Vector3(o.x, 0.2, o.z), { color: 0x8a8070, count: 14, speed: 0.8, spread: 1, life: 1.2, size: 1, area: new THREE.Vector3(o.r, 0, o.r), shrink: false });
      this.tween(1.1, (t) => mesh.scale.set(1, Math.max(0.02, t), 1));
      this.rebuildNav();
    }
  }

  private animateStage(dt: number) {
    for (const o of this.stage.children) {
      if (o.userData.float !== undefined) {
        o.position.y += Math.sin(this.now * 1.4 + o.userData.float) * dt * 0.4;
        o.rotation.y += dt * 0.6;
      }
    }
    for (const l of this.stageLights) l.intensity *= 0.98 + Math.random() * 0.04;
    const ring = this.waystone?.getObjectByName('ring') as THREE.Mesh | undefined;
    if (ring) {
      const waiting = [...this.heroes.values()].some((h) => h.data.status === 'waiting');
      (ring.material as THREE.MeshBasicMaterial).opacity = waiting ? 0.55 + 0.4 * Math.sin(this.now * 5) : 0.3;
      ring.rotation.z += dt * (waiting ? 1.5 : 0.3);
      if (waiting && Math.random() < dt * 20) {
        const a = Math.random() * Math.PI * 2;
        this.fx.sparks.emit(WAYSTONE.clone().add(new THREE.Vector3(Math.cos(a) * 1.3, 0.3, Math.sin(a) * 1.3)), { color: [0xffd23f, 0xfff1a0], count: 1, speed: 1.2, dir: new THREE.Vector3(0, 1, 0), spread: 0.1, life: 1, size: 0.3 });
      }
    }
  }

  // ---------------- boss ----------------

  private get bossPos() {
    return this.boss?.root.position ?? ARENA_C;
  }

  private bossForward() {
    return new THREE.Vector3(Math.sin(this.boss?.root.rotation.y ?? 0), 0, Math.cos(this.boss?.root.rotation.y ?? 0));
  }

  private buildBoss(rise = false) {
    this.boss?.dispose();
    const rig = this.biome.boss;
    const boss = new Monster(rig.kind);
    boss.model.traverse((o) => {
      if (/Eyes/.test(o.name) && (o as THREE.Mesh).isMesh) {
        (o as THREE.Mesh).material = new THREE.MeshBasicMaterial({ color: rig.eyes, toneMapped: false });
      }
    });
    boss.root.scale.setScalar(BOSS_SCALE);
    boss.root.position.copy(ARENA_C);
    this.bossFacing = Math.atan2(CAMP.x - ARENA_C.x, CAMP.z - ARENA_C.z);
    boss.root.rotation.y = this.bossFacing;
    this.scene.add(boss.root);
    this.boss = boss;
    this.bossEyes.color.set(rig.eyes);
    this.bossEyes.intensity = 8;
    this.bossDown = false;
    this.bossMode = 'idle';
    this.bossPath = [];
    this.charge = undefined;
    this.enraged = false;
    this.bossSpeed = 1.5 + Math.min(0.9, this.bossInfo().level * 0.012);
    if (rise && boss.has('Skeletons_Awaken_Floor')) {
      boss.play('Skeletons_Awaken_Floor', { once: true, then: 'Idle_Combat', fade: 0 });
      this.fx.shockwave(ARENA_C, rig.eyes, 6, 1.2);
      this.bossBusyUntil = this.now + 2;
    } else boss.play('Idle_Combat');
    this.drawBoss();
  }

  private bossChest() {
    const h = (this.boss?.height ?? 2) * BOSS_SCALE;
    return this.bossPos.clone().addScaledVector(this.bossForward(), 0.35).setY(h * 0.6);
  }

  private drawBoss() {
    const info = this.bossInfo();
    const el = ELEMENTS[this.biome.boss.element];
    this.hud.name.textContent = `${this.biome.boss.name}  ·  Nv ${info.level || '?'}`;
    this.hud.element.textContent = `${el.icon} ${el.label}`;
    this.hud.element.className = `a3-boss__el el-${this.biome.boss.element}`;
    this.hud.bar.style.width = `${Math.max(0, Math.min(1, info.pct)) * 100}%`;
    this.hud.bar.dataset.low = info.pct < 0.25 ? '1' : info.pct < 0.5 ? '2' : '';
    this.hud.hp.textContent = info.max ? `${fmtTokens(info.remaining)} / ${fmtTokens(info.max)} tokens` : 'lendo histórico…';
    // Pouca vida: o boss entra em fúria (mais rápido, ataca mais).
    if (info.max && info.pct < 0.2 && !this.enraged && this.boss && !this.bossDown) {
      this.enraged = true;
      this.bossSpeed *= 1.3;
      this.boss.play('Taunt', { once: true, then: 'Idle_Combat' });
      this.fx.pillar(this.bossPos, 0xff2a2a, 6, 1.2);
      floatText(this.scene, this.bossChest().setY(this.bossChest().y + 2.4), '💢 FÚRIA!', 'is-skill el-fire');
    }
    this.hud.boss.classList.toggle('is-rage', this.enraged);
  }

  private fighters() {
    return [...this.heroes.values()].filter((h) => h.data.status === 'working' && !h.override);
  }

  private updateBoss(dt: number) {
    const boss = this.boss;
    if (!boss || this.bossDown) return;
    const pos = boss.root.position;
    this.bossEyes.intensity += (5 - this.bossEyes.intensity) * 0.05;
    const h = boss.height * BOSS_SCALE;
    // à frente do boss e não colada nele: de cima, uma luz encostada estoura o bloom
    this.bossEyes.position.copy(pos).addScaledVector(this.bossForward(), 1.6).setY(h * 0.5);

    if (this.bossMode === 'walk') {
      const next = this.bossPath[0];
      if (!next) {
        this.bossMode = 'idle';
        boss.play('Idle_Combat');
      } else {
        const d = next.clone().sub(pos).setY(0);
        const len = d.length();
        if (len < 0.1) this.bossPath.shift();
        else {
          pos.addScaledVector(d.normalize(), Math.min(len, this.bossSpeed * dt));
          this.bossFacing = Math.atan2(d.x, d.z);
        }
      }
    } else if (this.bossMode === 'charge' && this.charge) {
      const c = this.charge;
      const left = c.to.clone().sub(pos).setY(0);
      const step = Math.min(left.length(), CHARGE_SPEED * dt);
      pos.addScaledVector(c.dir, step);
      if (Math.random() < dt * 40) this.fx.smoke.emit(pos.clone().setY(0.2), { color: [0x8a8070, 0x6a6258], count: 2, speed: 0.8, spread: 1, life: 0.8, size: 0.9, shrink: false });
      for (const o of this.obstacles) if (o.alive && Math.hypot(o.x - pos.x, o.z - pos.z) < o.r + BOSS_R * 0.8) this.smash(o);
      for (const hero of this.heroes.values()) {
        if (c.hit.has(hero.data.id) || hero.data.status !== 'working') continue;
        if (hero.actor.root.position.distanceTo(pos) < BOSS_R + 0.55) {
          c.hit.add(hero.data.id);
          this.knockback(hero, c.dir);
        }
      }
      if (left.length() <= step + 0.01) this.endCharge();
    } else if (this.bossMode === 'idle') {
      // encara o herói mais próximo que está lutando
      const f = this.fighters();
      if (f.length) {
        const near = f.reduce((a, b) => (a.actor.root.position.distanceTo(pos) < b.actor.root.position.distanceTo(pos) ? a : b));
        this.bossFacing = Math.atan2(near.actor.root.position.x - pos.x, near.actor.root.position.z - pos.z);
      }
      if (this.now > this.bossBusyUntil) {
        if (this.now >= this.bossNextAttack) this.bossTryAttack();
        else if (this.now >= this.bossNextMove) this.bossDecideMove();
      }
    }
    const turn = ((this.bossFacing - boss.root.rotation.y + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
    boss.root.rotation.y += turn * Math.min(1, dt * (this.bossMode === 'charge' ? 14 : 4));
  }

  /** Andar até outro ponto da arena (ou investir contra um herói distante). */
  private bossDecideMove() {
    const pos = this.bossPos;
    const f = this.fighters();
    this.bossNextMove = this.now + (this.enraged ? 2 : 3) + Math.random() * 3;
    const randomSpot = () => {
      const a = Math.random() * Math.PI * 2;
      const d = Math.sqrt(Math.random()) * BOSS_ROAM;
      return new THREE.Vector3(ARENA_C.x + Math.cos(a) * d, 0, ARENA_C.z + Math.sin(a) * d);
    };
    if (!f.length) {
      if (Math.random() < 0.5) this.bossWalkTo(randomSpot(), 0.6);
      return;
    }
    const far = f.filter((h) => !h.moving && h.actor.root.position.distanceTo(pos) > 4.2 && this.navBoss.free(h.actor.root.position.x, h.actor.root.position.z));
    const roll = Math.random();
    if (roll < (this.enraged ? 0.45 : 0.3) && far.length && this.bossInfo().level >= 1) {
      this.bossCharge(far[Math.floor(Math.random() * far.length)]);
    } else if (roll < 0.8) {
      // vai em direção ao grupo, sem sair da área do boss
      const c = new THREE.Vector3();
      for (const h of f) c.add(h.actor.root.position);
      c.multiplyScalar(1 / f.length);
      const spot = randomSpot().lerp(c, 0.35);
      const off = spot.clone().sub(ARENA_C).setY(0);
      if (off.length() > BOSS_ROAM) spot.copy(ARENA_C).addScaledVector(off.normalize(), BOSS_ROAM);
      this.bossWalkTo(spot, 1);
    }
  }

  private bossWalkTo(spot: THREE.Vector3, speed: number) {
    const path = this.navBoss.path(this.bossPos, spot);
    if (!path.length || this.bossPos.distanceTo(path[path.length - 1]) < 1) return;
    this.bossPath = path;
    this.bossMode = 'walk';
    this.boss!.play('Walking_A', { speed });
  }

  /** Investida: faixa de perigo no chão, rugido, e o boss atravessa tudo — obstáculos inclusive. */
  private bossCharge(target: Hero) {
    const boss = this.boss!;
    const from = this.bossPos.clone();
    const dir = target.actor.root.position.clone().sub(from).setY(0).normalize();
    // vai até um pouco além do alvo, parando antes da borda da arena
    let to = from.clone();
    for (let d = 0; d < 16; d += 0.25) {
      const p = from.clone().addScaledVector(dir, d);
      if (Math.hypot(p.x - ARENA_C.x, p.z - ARENA_C.z) > ARENA_R - 1.2) break;
      to = p;
      if (d > target.actor.root.position.distanceTo(from) + 2.5) break;
    }
    if (to.distanceTo(from) < 3) return;
    this.bossMode = 'windup';
    this.bossFacing = Math.atan2(dir.x, dir.z);
    boss.play('Taunt', { once: true, speed: 1.5 });
    this.bossEyes.intensity = 22;
    floatText(this.scene, this.bossChest().add(new THREE.Vector3(0, 2.4, 0)), '💢 Investida!', 'is-skill el-fire');
    const windup = this.enraged ? 0.75 : 1;
    this.dangerZoneLine(from, to.clone().addScaledVector(dir, BOSS_R), BOSS_R * 2 + 0.4, windup);
    // quem está na faixa tenta sair
    for (const h of this.heroes.values()) {
      if (h.data.status !== 'working') continue;
      const p = h.actor.root.position;
      const t = THREE.MathUtils.clamp(p.clone().sub(from).dot(dir), 0, from.distanceTo(to));
      const closest = from.clone().addScaledVector(dir, t);
      if (closest.distanceTo(p) < BOSS_R + 0.8) {
        const side = new THREE.Vector3(-dir.z, 0, dir.x);
        if (side.dot(p.clone().sub(closest)) < 0) side.negate();
        this.after(0.2 + Math.random() * 0.3, () => this.tryDodge(h, p.clone().addScaledVector(side, BOSS_R + 1.6 - closest.distanceTo(p)), windup));
      }
    }
    const me = boss;
    this.after(windup, () => {
      if (me !== this.boss || this.bossDown) return;
      this.charge = { to, dir, hit: new Set() };
      this.bossMode = 'charge';
      me.play('Running_A');
    });
  }

  private endCharge() {
    const boss = this.boss!;
    this.charge = undefined;
    this.bossMode = 'idle';
    boss.play('Hit_A', { once: true, then: 'Idle_Combat' });
    this.fx.shockwave(this.bossPos, 0xd9c8a0, 4, 0.5);
    this.fx.quake(0.3);
    this.bossBusyUntil = this.now + 1;
    this.bossNextAttack = Math.max(this.bossNextAttack, this.now + 2);
  }

  private bossTryAttack() {
    const level = this.bossInfo().level || 1;
    const base = Math.min(9, Math.max(3, 9 - level * 0.09)) * (this.enraged ? 0.7 : 1);
    this.bossNextAttack = this.now + base + Math.random() * 2.5;
    // Só quem está lutando vira alvo: ociosos descansam na fogueira e quem espera você fica na retaguarda.
    const targets = this.fighters().filter((h) => !h.moving);
    if (!targets.length) {
      if (Math.random() < 0.4) this.boss!.play('Taunt', { once: true, then: 'Idle_Combat' });
      return;
    }
    this.bossBusyUntil = this.now + 2.2;
    this.bossAttack(targets);
  }

  private bossAttack(targets: Hero[]) {
    const boss = this.boss!;
    const rig = this.biome.boss;
    // aviso: olhos brilham forte antes do golpe
    this.bossEyes.intensity = 22;
    boss.flash(0x551111, 0.35);
    const skill = Math.random() < 0.5 ? 0 : 1;
    const el = ELEMENTS[rig.element];
    floatText(this.scene, this.bossChest().add(new THREE.Vector3(0, 2.6, 0)), `${el.icon} ${el.skills[skill]}!`, `is-skill el-${rig.element}`);
    this.bossSkill(rig.element, skill, targets, el.color);
  }

  /** Os dois ataques de cada elemento. Áreas de perigo aparecem no chão antes do impacto. */
  private bossSkill(element: string, skill: number, targets: Hero[], color: number) {
    const boss = this.boss!;
    const bpos = this.bossPos.clone();
    const alive = () => boss === this.boss && !this.bossDown;
    const some = (n: number) => [...targets].sort(() => Math.random() - 0.5).slice(0, n);
    const play = (anim: string) => boss.play(anim, { once: true, then: 'Idle_Combat' });
    const center = () => {
      const c = new THREE.Vector3();
      for (const h of targets) c.add(h.actor.root.position);
      return c.multiplyScalar(1 / Math.max(1, targets.length)).setY(0);
    };
    const at = (h: Hero) => h.actor.root.position.clone().setY(0);

    switch (`${element}:${skill}`) {
      case 'nature:0': // Raízes Espinhosas: brotam sob até 3 heróis e prendem
        play('Spellcast_Summon');
        some(3).forEach((h, i) => {
          const spot = at(h);
          const delay = 0.8 + i * 0.2;
          this.dangerZone(spot, 0.95, delay, color);
          this.dodgeFrom(spot, 0.95, delay);
          this.after(delay, () => {
            if (!alive()) return;
            this.fx.spikes(spot, 0x4a7a2a, { count: 8, radius: 0.7, height: 1.7, seconds: 2.4 });
            if (h.actor.root.position.distanceTo(spot) < 1.1) this.heroHit(h, 'enraizado!', color, ['root', 2.4]);
          });
        });
        break;
      case 'nature:1': {
        // Esporos Venenosos: nuvem sobre o grupo
        play('Spellcast_Long');
        const c = center();
        this.dangerZone(c, 3, 0.9, color);
        this.dodgeFrom(c, 3, 0.9);
        this.after(0.9, () => {
          if (!alive()) return;
          this.fx.cloud(c, 0x7dff6a, 2.4, 3);
          for (const h of targets) if (h.actor.root.position.distanceTo(c) < 3.2) this.heroHit(h, 'envenenado!', color, ['poison', 4]);
        });
        break;
      }
      case 'shadow:0': // Rajada Sombria: virotes em sequência
        play('1H_Ranged_Shooting');
        for (let i = 0; i < 4; i++) {
          const h = targets[Math.floor(Math.random() * targets.length)];
          this.after(0.3 + i * 0.28, () => {
            if (!alive()) return;
            this.fx.bolt(this.bossChest(), () => this.heroChest(h), color).then(() => this.heroHit(h, 'amaldiçoado!', color, ['curse', 3]));
          });
        }
        break;
      case 'shadow:1': // Véu das Trevas: a arena escurece e tentáculos sombrios atacam
        play('Spellcast_Raise');
        this.darken(2.6);
        some(4).forEach((h, i) => {
          const spot = at(h);
          const delay = 1 + i * 0.25;
          this.dangerZone(spot, 0.8, delay, color);
          this.dodgeFrom(spot, 0.8, delay);
          this.after(delay, () => {
            if (!alive()) return;
            this.fx.spikes(spot, color, { count: 5, radius: 0.5, height: 2.2, seconds: 1.2, glow: true });
            if (h.actor.root.position.distanceTo(spot) < 1) this.heroHit(h, 'amaldiçoado!', color, ['curse', 3]);
          });
        });
        break;
      case 'earth:0': {
        // Tempestade de Areia: um tornado atravessa a arena passando pelo grupo
        play('2H_Melee_Attack_Spinning');
        const hit = new Set<string>();
        const dir = center().sub(bpos).setY(0).normalize();
        if (!dir.lengthSq()) dir.set(-1, 0, 0);
        const from = bpos.clone().addScaledVector(dir, 1.5);
        const to = bpos.clone().addScaledVector(dir, 16);
        this.dangerZoneLine(from, to, 3, 0.7, color);
        this.after(0.7, () => {
          if (!alive()) return;
          this.fx.vortex(from, to, 0xd9a25a, 2.8, (p) => {
            for (const h of targets) {
              if (hit.has(h.data.id) || h.actor.root.position.distanceTo(p) > 1.8) continue;
              hit.add(h.data.id);
              this.heroHit(h, 'cegado!', color, ['blind', 2.5]);
            }
          });
        });
        break;
      }
      case 'earth:1': {
        // Terremoto: salto, onda de choque e estacas de pedra em direção ao grupo. Os ágeis pulam a onda.
        play('1H_Melee_Attack_Jump_Chop');
        const c = center();
        const a0 = Math.atan2(c.z - bpos.z, c.x - bpos.x);
        this.dangerZone(bpos, 9, boss.duration('1H_Melee_Attack_Jump_Chop') * 0.55, color);
        this.after(boss.duration('1H_Melee_Attack_Jump_Chop') * 0.55, () => {
          if (!alive()) return;
          this.fx.shockwave(bpos, color, 14);
          this.fx.quake(0.5);
          for (const r of [3, 5.5, 8]) {
            this.after(r / 12, () => {
              for (let k = -2; k <= 2; k++) {
                const a = a0 + k * 0.45;
                this.fx.spikes(new THREE.Vector3(bpos.x + Math.cos(a) * r, 0, bpos.z + Math.sin(a) * r), 0x8a6a4a, { count: 4, radius: 0.5, height: 1.3, seconds: 1.4 });
              }
            });
          }
          for (const h of targets) {
            this.after(h.actor.root.position.distanceTo(bpos) / 12, () => {
              if (Math.random() < DODGE[h.data.cls] && this.canDodge(h)) return this.jump(h);
              this.heroHit(h, 'atordoado!', color, ['stun', 1.6]);
            });
          }
        });
        break;
      }
      case 'ice:0': // Chuva de Estalactites: caem sobre os heróis e em volta
        play('Spellcast_Summon');
        some(5).forEach((h, i) =>
          this.after(0.5 + i * 0.22, () => {
            if (!alive()) return;
            const spot = at(h);
            this.dangerZone(spot, 1.3, 0.75, color);
            this.dodgeFrom(spot, 1.3, 0.7);
            this.fx.falling(spot, color, 'icicle').then(() => {
              if (h.actor.root.position.distanceTo(spot) < 1.4) this.heroHit(h, 'congelado!', color, ['freeze', 2]);
            });
          }),
        );
        for (let i = 0; i < 4; i++) {
          this.after(0.6 + i * 0.3, () => {
            if (!alive()) return;
            const a = Math.random() * Math.PI * 2;
            const d = Math.random() * (ARENA_R - 1);
            const spot = new THREE.Vector3(ARENA_C.x + Math.cos(a) * d, 0, ARENA_C.z + Math.sin(a) * d);
            this.dangerZone(spot, 1.3, 0.75, color);
            this.fx.falling(spot, color, 'icicle');
          });
        }
        break;
      case 'ice:1': // Nova Congelante: explosão de gelo ao redor do boss
        play('2H_Melee_Attack_Spin');
        this.dangerZone(bpos, 7.5, 0.6, color);
        this.after(0.6, () => {
          if (!alive()) return;
          this.fx.shockwave(bpos, color, 9, 0.7);
          this.fx.spikes(bpos, 0xbfe9ff, { count: 16, radius: 3.4, height: 1.5, seconds: 2 });
          this.fx.burst(bpos.clone().setY(1), [0xffffff, color], 80, 7);
          for (const h of targets) if (h.actor.root.position.distanceTo(bpos) < 7.5) this.heroHit(h, 'congelado!', color, ['freeze', 2.2]);
        });
        break;
      case 'fire:0': // Chuva de Meteoros: esmagam até os obstáculos
        play('Spellcast_Summon');
        some(5).forEach((h, i) =>
          this.after(0.5 + i * 0.25, () => {
            if (!alive()) return;
            const spot = at(h).add(new THREE.Vector3((Math.random() - 0.5) * 0.6, 0, (Math.random() - 0.5) * 0.6));
            this.dangerZone(spot, 1.7, 0.75, color);
            this.dodgeFrom(spot, 1.7, 0.7);
            this.fx.falling(spot, color, 'meteor').then(() => {
              for (const o of this.obstacles) if (o.alive && Math.hypot(o.x - spot.x, o.z - spot.z) < o.r + 1) this.smash(o);
              if (h.actor.root.position.distanceTo(spot) < 1.8) this.heroHit(h, 'queimado!', color, ['burn', 3.5]);
            });
          }),
        );
        break;
      case 'fire:1': // Erupção: colunas de lava sob os heróis
        play('Spellcast_Raise');
        some(4).forEach((h, i) => {
          const spot = at(h);
          const delay = 0.9 + i * 0.15;
          this.dangerZone(spot, 1.2, delay, color);
          this.dodgeFrom(spot, 1.2, delay);
          this.fx.sparks.emit(spot.clone().setY(0.1), { color: [color, 0xffe066], count: 30, speed: 0.6, dir: new THREE.Vector3(0, 0.5, 0), life: 0.8, size: 0.3, area: new THREE.Vector3(0.6, 0, 0.6) });
          this.after(delay, () => {
            if (!alive()) return;
            this.fx.spikes(spot, color, { count: 5, radius: 0.4, height: 2.8, seconds: 1, glow: true });
            this.fx.sparks.emit(spot.clone().setY(0.3), { color: [color, 0xffe066], count: 50, speed: 5, dir: new THREE.Vector3(0, 1.4, 0), spread: 0.3, life: 0.9, size: 0.45, gravity: 6 });
            if (h.actor.root.position.distanceTo(spot) < 1.4) this.heroHit(h, 'queimado!', color, ['burn', 3]);
          });
        });
        break;
      case 'arcane:0': {
        // Corrente Arcana: raio que salta de herói em herói
        play('Spellcast_Shoot');
        const chain = some(4);
        let from = this.bossChest();
        chain.forEach((h, i) => {
          const start = from.clone();
          this.after(0.35 + i * 0.3, () => {
            if (!alive()) return;
            this.fx.beam(start, () => this.heroChest(h), color, 0.35).then(() => this.heroHit(h, 'corrompido!', color, ['curse', 2.5]));
          });
          from = this.heroChest(h);
        });
        break;
      }
      default: {
        // Singularidade: buraco negro puxa os heróis e explode
        play('Spellcast_Long');
        const c = center().setY(1.4);
        this.dangerZone(c.clone().setY(0), 3.5, 1.8, color);
        const pulled = targets.filter((h) => h.pose === 'standing' && !h.moving && h.actor.root.position.distanceTo(c) < 6);
        for (const h of pulled) {
          const start = h.actor.root.position.clone();
          const end = this.navHero.nearestFree(start.clone().lerp(c.clone().setY(0), 0.45));
          h.lockUntil = this.now + 2;
          h.path = [];
          this.tween(1.6, (t) => h.actor.root.position.lerpVectors(start, end, t));
        }
        this.fx.singularity(c, color, 1.8).then(() => {
          for (const h of pulled) this.heroHit(h, 'corrompido!', color, ['stun', 1.5]);
        });
      }
    }
  }

  /** Círculo de perigo no chão que se enche até o impacto. */
  private dangerZone(at: THREE.Vector3, radius: number, seconds: number, color = 0xff3a2a) {
    const g = dangerCircle(radius, color);
    g.position.set(at.x, 0, at.z);
    this.scene.add(g);
    this.animateDanger(g, seconds);
  }

  private dangerZoneLine(from: THREE.Vector3, to: THREE.Vector3, width: number, seconds: number, color = 0xff3a2a) {
    const g = dangerLine(from, to, width, color);
    this.scene.add(g);
    this.animateDanger(g, seconds, true);
  }

  private animateDanger(g: THREE.Group, seconds: number, line = false) {
    const fill = g.userData.fill as THREE.Mesh;
    let t = 0;
    this.fx.add((dt) => {
      t += dt;
      const k = Math.min(1, t / seconds);
      if (line) fill.scale.y = Math.max(0.01, k);
      else fill.scale.setScalar(Math.max(0.01, k));
      const fade = t > seconds ? 1 - (t - seconds) / 0.25 : 1;
      g.traverse((o) => {
        const m = (o as THREE.Mesh).material as THREE.MeshBasicMaterial | undefined;
        if (!m) return;
        m.userData.base ??= m.opacity;
        m.opacity = m.userData.base * fade * (o === fill ? 1 : 0.75 + 0.25 * Math.sin(t * 18));
      });
      if (fade > 0) return true;
      g.removeFromParent();
      g.traverse((o) => {
        const m = o as THREE.Mesh;
        m.geometry?.dispose();
        (m.material as THREE.Material | undefined)?.dispose();
      });
      return false;
    });
  }

  private canDodge(h: Hero) {
    const stuck = h.ailment && (h.ailment.kind === 'freeze' || h.ailment.kind === 'root' || h.ailment.kind === 'stun');
    return h.data.status === 'working' && h.pose === 'standing' && !stuck && this.heroes.has(h.data.id);
  }

  /** Heróis dentro da área tentam rolar para fora (cada classe com sua agilidade). */
  private dodgeFrom(center: THREE.Vector3, radius: number, impactIn: number) {
    for (const h of this.heroes.values()) {
      const p = h.actor.root.position;
      const d = Math.hypot(p.x - center.x, p.z - center.z);
      if (d > radius + 0.3 || h.data.status !== 'working') continue;
      const away = d > 0.05 ? p.clone().sub(center).setY(0).normalize() : new THREE.Vector3(Math.random() - 0.5, 0, Math.random() - 0.5).normalize();
      const escape = center.clone().addScaledVector(away, radius + 0.9);
      this.after(0.15 + Math.random() * 0.25, () => this.tryDodge(h, escape, impactIn));
    }
  }

  private tryDodge(h: Hero, escape: THREE.Vector3, impactIn: number) {
    if (!this.canDodge(h) || Math.random() > DODGE[h.data.cls]) return;
    const a = h.actor;
    const start = a.root.position.clone();
    const end = this.navHero.nearestFree(escape.setY(0));
    if (end.distanceTo(start) > 4) return;
    const dir = end.clone().sub(start);
    const rel = ((Math.atan2(dir.x, dir.z) - a.root.rotation.y + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
    const anim = Math.abs(rel) < Math.PI / 4 ? 'Dodge_Forward' : Math.abs(rel) > (Math.PI * 3) / 4 ? 'Dodge_Backward' : rel > 0 ? 'Dodge_Left' : 'Dodge_Right';
    a.play(anim, { once: true, speed: 1.4, then: h.rig.combatIdle, fade: 0.08 });
    h.lockUntil = this.now + 0.55;
    h.holdUntil = this.now + impactIn + 0.6;
    h.path = [];
    h.moving = false;
    this.tween(0.45, (t) => a.root.position.lerpVectors(start, end, t));
    floatText(this.scene, this.heroHead(h), 'esquivou!', 'is-dodge');
  }

  /** Pula a onda de choque do terremoto. */
  private jump(h: Hero) {
    const a = h.actor;
    a.play('Jump_Full_Short', { once: true, then: h.rig.combatIdle, fade: 0.05 });
    h.lockUntil = this.now + 0.9;
    const base = a.root.position.y;
    this.tween(0.6, (t) => (a.root.position.y = base + Math.sin(Math.PI * t) * 0.6), () => (a.root.position.y = 0));
    floatText(this.scene, this.heroHead(h), 'pulou!', 'is-dodge');
  }

  /** Atropelado pela investida do boss: voa para o lado (o paladino ainda pode bloquear). */
  private knockback(h: Hero, dir: THREE.Vector3) {
    const a = h.actor;
    const p = a.root.position.clone();
    const side = new THREE.Vector3(-dir.z, 0, dir.x);
    const toHero = p.clone().sub(this.bossPos).setY(0);
    if (side.dot(toHero) < 0) side.negate();
    const blocked = h.data.cls === 'paladin' && Math.random() < 0.4;
    const push = side.multiplyScalar(blocked ? 0.8 : 2.4).addScaledVector(dir, blocked ? 0.3 : 1.2);
    const end = this.navHero.nearestFree(p.clone().add(push));
    h.path = [];
    h.moving = false;
    h.lockUntil = this.now + (blocked ? 0.6 : 1);
    h.stunUntil = Math.max(h.stunUntil, this.now + (blocked ? 0.6 : 1.6));
    h.nextAttack = Math.max(h.nextAttack, h.stunUntil + 0.3);
    this.tween(0.4, (t) => {
      a.root.position.lerpVectors(p, end, t);
      a.root.position.y = blocked ? 0 : Math.sin(Math.PI * t) * 0.8;
    });
    if (blocked) {
      a.play('Block_Hit', { once: true, then: h.rig.combatIdle, fade: 0.08 });
      this.fx.burst(this.heroChest(h), [0xffe680, 0xffffff], 24, 3);
      floatText(this.scene, this.heroHead(h), 'segurou!', 'is-block');
    } else {
      a.play(h.pose === 'standing' ? 'Hit_B' : 'Hit_A', { once: true, then: h.rig.combatIdle, fade: 0.05 });
      a.flash(0xffffff, 0.2);
      this.fx.burst(this.heroChest(h), [0xffffff, 0xd9c8a0], 20, 4);
      floatText(this.scene, this.heroHead(h), 'atropelado!', 'is-hurt');
    }
  }

  /** Escurece a arena por alguns segundos (Véu das Trevas). */
  private darken(seconds: number) {
    const hemi = this.hemi.intensity;
    const sun = this.sun.intensity;
    this.tween(0.4, (t) => {
      this.hemi.intensity = hemi * (1 - 0.75 * t);
      this.sun.intensity = sun * (1 - 0.85 * t);
    });
    this.after(seconds, () =>
      this.tween(0.8, (t) => {
        this.hemi.intensity = hemi * (0.25 + 0.75 * t);
        this.sun.intensity = sun * (0.15 + 0.85 * t);
      }),
    );
  }

  hitBoss(dmg: number | undefined, label: string | undefined, cls = '') {
    if (!this.boss || this.bossDown) return;
    this.boss.flash(0xffffff, 0.08);
    if (this.now > this.bossHitCooldown && this.boss.currentName === 'Idle_Combat') {
      this.bossHitCooldown = this.now + 1.2;
      this.boss.play(Math.random() < 0.5 ? 'Hit_A' : 'Hit_B', { once: true, then: 'Idle_Combat', fade: 0.1 });
    }
    const text = dmg ? `${label ? label + '  ' : ''}-${fmtTokens(dmg)}` : label;
    if (text) {
      const at = this.bossChest().add(new THREE.Vector3((Math.random() - 0.5) * 1.6, 1 + Math.random(), (Math.random() - 0.5) * 1.6));
      floatText(this.scene, at, text, `${dmg ? 'is-dmg' : 'is-tool'} ${cls}`);
    }
    if (dmg && dmg > 20_000) this.fx.quake(0.15);
    // golpes grandes arrancam moedas do boss
    if (dmg && dmg >= 30_000 && Math.random() < 0.4) {
      const name = CURRENCY[Math.floor(Math.random() * CURRENCY.length)];
      this.dropLoot(name, dmg >= 150_000 ? 'rare' : dmg >= 70_000 ? 'magic' : 'normal', 2.5, true);
    }
  }

  defeatBoss() {
    const boss = this.boss;
    if (!boss) return;
    this.bossDown = true;
    this.bossMode = 'idle';
    this.charge = undefined;
    boss.play(boss.has('Death_C_Skeletons') ? 'Death_C_Skeletons' : 'Death_A', { once: true, fade: 0.1 });
    this.fx.burst(this.bossChest(), [0xffffff, 0xffe066, this.biome.boss.eyes], 120, 7);
    this.fx.quake(0.5);
    this.bossEyes.intensity = 0;
    this.banner('VITÓRIA!', 'is-win');
    for (const h of this.heroes.values()) {
      if (h.data.status !== 'done' && h.pose === 'standing' && !h.moving) {
        h.lockUntil = this.now + 2.2;
        h.actor.play('Cheer', { once: true, then: h.rig.combatIdle });
      }
    }
    // O boss explode em saque; os heróis correm para pegar.
    const fighters = [...this.heroes.values()].filter((h) => h.data.status !== 'done').length;
    const n = THREE.MathUtils.clamp(4 + fighters, 5, 10);
    const luck = Math.min(2, this.bossInfo().level / 25);
    for (let i = 0; i < n; i++) {
      this.after(0.5 + i * 0.12, () => {
        if (boss !== this.boss) return;
        const rarity = i === 0 ? (Math.random() < 0.5 ? 'unique' : 'rare') : rollRarity(luck);
        this.dropLoot(lootName(rarity), rarity, 3.6, false);
      });
    }
    this.after(2.7, () => boss === this.boss && this.assignLoot());
    // Boss derrotado: os heróis viajam para um cenário novo, com outro boss.
    this.after(7, () => {
      if (boss !== this.boss) return;
      this.hud.fade.classList.add('is-on');
      this.after(0.6, () => {
        if (boss !== this.boss) return;
        this.buildStage(true, true);
        this.arriveByPortal();
        this.hud.fade.classList.remove('is-on');
        this.banner(`${this.biome.icon} ${this.biome.name}`, 'is-realm', `${this.biome.boss.name} se ergue!`);
      });
    });
  }

  /** Reino novo: todos saem de um portal ao lado do acampamento. */
  private arriveByPortal() {
    this.fx.pillar(PORTAL, 0x7af0ff, 6, 2);
    this.fx.shockwave(PORTAL, 0x7af0ff, 4, 0.8);
    let i = 0;
    for (const h of this.heroes.values()) {
      h.override = undefined;
      h.lootQueue = [];
      h.path = [];
      const a = (i++ / Math.max(1, this.heroes.size)) * Math.PI * 2;
      h.actor.root.position.copy(this.navHero.nearestFree(PORTAL.clone().add(new THREE.Vector3(Math.cos(a) * 1.2, 0, Math.sin(a) * 1.2))));
      h.repositionAt = 0;
      if (h.pose !== 'standing') {
        h.pose = 'standing';
        h.actor.play('Idle');
      }
    }
  }

  private banner(text: string, cls: string, sub?: string) {
    const b = this.hud.banner;
    b.className = `a3-banner ${cls}`;
    b.innerHTML = '';
    const main = document.createElement('div');
    main.textContent = text;
    b.appendChild(main);
    if (sub) {
      const s = document.createElement('small');
      s.textContent = sub;
      b.appendChild(s);
    }
    void b.offsetWidth; // reinicia a animação CSS
    b.classList.add('is-on');
    this.after(2.6, () => b.classList.remove('is-on'));
  }

  // ---------------- saque ----------------

  /** Item sai do boss num arco e cai no chão por perto. */
  private dropLoot(name: string, rarity: Rarity, spread: number, currency: boolean) {
    const { group, label } = lootDrop(name, rarity);
    const from = this.bossChest();
    let to = this.bossPos.clone();
    for (let tries = 0; tries < 10; tries++) {
      const a = Math.random() * Math.PI * 2;
      const d = BOSS_R + 0.6 + Math.random() * spread;
      to = this.navHero.nearestFree(this.bossPos.clone().add(new THREE.Vector3(Math.cos(a) * d, 0, Math.sin(a) * d)));
      if (this.loot.every((l) => l.pos.distanceTo(to) > 0.8)) break;
    }
    group.position.copy(from);
    this.scene.add(group);
    const loot: Loot = { group, label, name, rarity, pos: to, landed: false, currency, claimed: false, expires: this.now + (currency ? 30 : 60) };
    this.loot.push(loot);
    const beam = group.getObjectByName('beam');
    if (beam) beam.visible = false;
    this.tween(0.8, (t) => {
      group.position.lerpVectors(from, to, t);
      group.position.y = from.y * (1 - t) + Math.sin(Math.PI * t) * 2.4;
    }, () => {
      group.position.copy(to);
      loot.landed = true;
      label.visible = true;
      if (beam) beam.visible = true;
      this.fx.sparks.emit(to.clone().setY(0.2), { color: [RARITY[rarity].color, 0xffffff], count: 14, speed: 1.5, spread: 1, life: 0.5, size: 0.3 });
    });
  }

  /** Cada item vai para o herói mais perto que ainda está de pé. */
  private assignLoot() {
    const free = this.loot.filter((l) => l.landed && !l.claimed);
    const pickers = [...this.heroes.values()].filter((h) => h.data.status !== 'done' && h.pose === 'standing');
    if (!pickers.length) return;
    for (const l of free) {
      const h = pickers.reduce((a, b) => (a.actor.root.position.distanceTo(l.pos) + a.lootQueue.length * 3 < b.actor.root.position.distanceTo(l.pos) + b.lootQueue.length * 3 ? a : b));
      l.claimed = true;
      h.lootQueue.push(l);
    }
    for (const h of pickers) this.nextLoot(h);
  }

  private nextLoot(h: Hero) {
    const l = h.lootQueue.shift();
    if (!l || !this.loot.includes(l)) {
      h.override = undefined;
      if (h.lootQueue.length) this.nextLoot(h);
      return;
    }
    h.override = {
      pos: l.pos.clone(),
      onArrive: () => {
        h.override = undefined;
        h.actor.play('PickUp', { once: true, speed: 1.6, then: h.data.status === 'working' ? h.rig.combatIdle : 'Idle' });
        h.lockUntil = this.now + 0.6;
        this.after(0.3, () => this.collect(h, l));
        this.after(0.6, () => this.nextLoot(h));
      },
    };
    h.path = [];
  }

  private collect(h: Hero, l: Loot) {
    if (!this.loot.includes(l)) return;
    this.removeLoot(l);
    this.fx.sparks.emit(l.pos.clone().setY(0.4), { color: [RARITY[l.rarity].color, 0xffffff], count: 24, speed: 2.5, dir: new THREE.Vector3(0, 1.5, 0), spread: 0.6, life: 0.7, size: 0.35 });
    floatText(this.scene, this.heroHead(h), `+ ${l.name}`, `is-loot is-${l.rarity}`);
  }

  private updateLoot(dt: number) {
    for (const l of [...this.loot]) {
      const item = l.group.getObjectByName('item');
      if (item) {
        item.rotation.y += dt * 2;
        item.position.y = l.landed ? 0.05 + Math.sin(this.now * 3 + l.pos.x) * 0.05 : 0;
      }
      const beam = l.group.getObjectByName('beam') as THREE.Mesh | undefined;
      if (beam) (beam.material as THREE.MeshBasicMaterial).opacity = 0.3 + 0.15 * Math.sin(this.now * 4 + l.pos.z);
      if (!l.landed) continue;
      if (this.now > l.expires) {
        this.removeLoot(l);
        continue;
      }
      // moedas: quem passar por cima pega
      if (l.currency && !l.claimed) {
        for (const h of this.heroes.values()) {
          if (h.data.status === 'done') continue;
          if (h.actor.root.position.distanceTo(l.pos) < 0.9) {
            this.collect(h, l);
            break;
          }
        }
      }
    }
  }

  private removeLoot(l: Loot) {
    this.loot = this.loot.filter((x) => x !== l);
    l.group.removeFromParent();
    l.label.element.remove();
    l.group.traverse((o) => {
      const m = o as THREE.Mesh;
      m.geometry?.dispose();
      (m.material as THREE.Material | undefined)?.dispose();
    });
  }

  private clearLoot() {
    for (const l of [...this.loot]) this.removeLoot(l);
    for (const h of this.heroes.values()) {
      h.override = undefined;
      h.lootQueue = [];
    }
  }

  // ---------------- heróis ----------------

  private makeHero(d: ArenaHero): Hero {
    const rig = HERO_RIGS[d.cls];
    const actor = new Actor(rig.model, { hide: rig.hide, attach: rig.attach });
    const scale = HERO_SCALE * (d.isLeader ? 1 : 0.8);
    // Subagentes da mesma classe variam um pouco de cor, para dar para distinguir.
    if (!d.isLeader) actor.tint(ROLE_TINTS[seedOf(d.role ?? d.id) % ROLE_TINTS.length], 0.25);
    actor.root.scale.setScalar(scale);
    actor.root.position.copy(this.navHero.nearestFree(PORTAL.clone().add(new THREE.Vector3(Math.random() - 0.5, 0, Math.random() - 0.5))));
    this.scene.add(actor.root);
    this.fx.pillar(actor.root.position, 0x7af0ff, 3, 0.8);

    const ring = new THREE.Mesh(
      new THREE.RingGeometry(0.42, 0.52, 32),
      new THREE.MeshBasicMaterial({ color: PROVIDER_RING[d.provider], transparent: true, opacity: 0.85, side: THREE.DoubleSide, toneMapped: false }),
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.03;
    actor.root.add(ring);

    const hit = new THREE.Mesh(new THREE.CylinderGeometry(0.6, 0.6, actor.height, 8), new THREE.MeshBasicMaterial({ visible: false }));
    hit.position.y = actor.height / 2;
    hit.userData.heroId = d.id;
    actor.root.add(hit);

    const tagEl = document.createElement('div');
    tagEl.className = `a3-tag${d.isLeader ? ' is-leader' : ''}`;
    const levelEl = document.createElement('span');
    levelEl.className = 'a3-tag__lv';
    const nameEl = document.createElement('span');
    nameEl.className = 'a3-tag__nm';
    const mana = document.createElement('div');
    mana.className = 'a3-mana';
    const manaEl = document.createElement('i');
    mana.appendChild(manaEl);
    tagEl.append(levelEl, nameEl, mana);
    const tag = new CSS2DObject(tagEl);
    tag.position.set(0, actor.height + 0.35, 0);
    actor.root.add(tag);

    const h: Hero = {
      data: d,
      rig,
      actor,
      scale,
      hit,
      ring,
      tag,
      tagEl,
      nameEl,
      levelEl,
      manaEl,
      target: actor.root.position.clone(),
      path: [],
      pathGoal: actor.root.position.clone(),
      repathAt: 0,
      facing: 0,
      pose: 'standing',
      moving: false,
      lockUntil: 0,
      stunUntil: 0,
      holdUntil: 0,
      slotAngle: NaN,
      repositionAt: 0,
      nextAttack: this.now + 1 + Math.random() * 2,
      pending: 0,
      dmgQueue: [],
      nextGasp: 0,
      nextZ: 0,
      hovered: false,
      lootQueue: [],
    };
    actor.play('Idle');
    return h;
  }

  private removeHero(h: Hero) {
    this.clearAilment(h);
    h.tagEl.remove();
    h.bubble?.element.remove();
    h.actor.dispose();
  }

  private syncHeroes(d: ArenaData) {
    const seen = new Set<string>();
    for (const hd of d.heroes) {
      seen.add(hd.id);
      let h = this.heroes.get(hd.id);
      if (!h) {
        h = this.makeHero(hd);
        this.heroes.set(hd.id, h);
      } else {
        const prev = h.data;
        if (hd.tools > prev.tools && hd.status === 'working') h.pending = Math.min(3, h.pending + hd.tools - prev.tools);
        if (hd.errors > prev.errors) this.bossCounter(h);
        // Tokens novos desta sessão viram dano de verdade (só depois que o histórico já carregou).
        if (this.progressSeen && hd.xp > prev.xp) queueDamage(h, hd.xp - prev.xp);
        // Saltos grandes são a carga inicial do histórico, não um level up de verdade.
        if (hd.level > prev.level && prev.level > 1 && hd.level - prev.level <= 2) this.levelUp(h, hd.level);
        // A mana voltou de repente: a sessão foi compactada.
        if (prev.mana !== null && hd.mana !== null && hd.mana - prev.mana > 0.25) this.meditate(h);
        if (hd.status === 'working' && prev.status !== 'working') h.repositionAt = 0;
      }
      h.data = hd;
      this.decorate(h, d.selectedId);
    }
    for (const [id, h] of this.heroes) {
      if (seen.has(id)) continue;
      this.heroes.delete(id);
      this.removeHero(h);
    }
    this.layout();
  }

  private decorate(h: Hero, selectedId: string | null) {
    const d = h.data;
    h.levelEl.textContent = `Nv ${d.level}`;
    h.nameEl.textContent = short(d.isLeader ? d.title : (d.role ?? d.title), 26);
    const selected = d.id === selectedId;
    h.tagEl.classList.toggle('is-selected', selected);
    h.tagEl.classList.toggle('show-name', (d.isLeader && d.status === 'working') || selected || h.hovered || d.status === 'waiting');
    h.tagEl.classList.toggle('is-done', d.status === 'done');
    const mana = d.mana;
    h.manaEl.parentElement!.style.display = mana === null ? 'none' : '';
    if (mana !== null) {
      h.manaEl.style.width = `${Math.max(0, Math.min(1, mana)) * 100}%`;
      h.manaEl.parentElement!.classList.toggle('is-low', mana < 0.2);
    }
    const waiting = d.status === 'waiting';
    if (waiting && !h.bubble) {
      // A animação fica no filho: o `transform` do wrapper é do CSS2DRenderer.
      const el = document.createElement('div');
      const inner = document.createElement('div');
      inner.className = 'a3-bubble';
      inner.textContent = '!';
      el.appendChild(inner);
      h.bubble = new CSS2DObject(el);
      h.bubble.position.set(0, h.actor.height + 1.05, 0);
      h.actor.root.add(h.bubble);
    } else if (!waiting && h.bubble) {
      h.bubble.removeFromParent();
      h.bubble.element.remove();
      h.bubble = undefined;
    }
    (h.ring.material as THREE.MeshBasicMaterial).color.set(waiting ? 0xffd23f : selected ? 0xffffff : PROVIDER_RING[d.provider]);
  }

  /** Destino de quem não está lutando (os que lutam se posicionam em volta do boss, ver combatGoal). */
  private layout() {
    const order = [...this.heroes.values()].sort((a, b) => Number(b.data.isLeader) - Number(a.data.isLeader) || a.data.id.localeCompare(b.data.id));
    const waiting = order.filter((h) => h.data.status === 'waiting');
    const idle = order.filter((h) => h.data.status === 'idle');
    const done = order.filter((h) => h.data.status === 'done');
    const ring = (list: Hero[], c: THREE.Vector3, r0: number, per: number) =>
      list.forEach((h, i) => {
        const n = Math.floor(i / per);
        const inRing = Math.min(per, list.length - n * per);
        const a = ((i % per) / inRing) * Math.PI * 2 + n * 0.4 + 0.3;
        const r = r0 + n * 1;
        h.target.copy(this.navHero.nearestFree(new THREE.Vector3(c.x + Math.cos(a) * r, 0, c.z + Math.sin(a) * r)));
      });
    ring(waiting, WAYSTONE, 2.1, 8);
    ring(idle, CAMP, 1.6, 8);
    done.forEach((h, i) => h.target.copy(this.navHero.nearestFree(iso(-17.2 + (i % 5) * 1.25, 1 - Math.floor(i / 5) * 1.25))));
  }

  /**
   * Posição de combate de quem está trabalhando: corpo a corpo colado no boss,
   * assassinos no meio, magia e tiro de longe e com linha de visada. Quem está
   * no alcance fica parado; os de longe trocam de lugar de tempos em tempos.
   */
  private combatGoal(h: Hero) {
    if (this.bossDown || h.override) return;
    const pos = h.actor.root.position;
    const bp = this.bossPos;
    const style = h.rig.style;
    const want = style === 'melee' ? BOSS_R + 1.15 : style === 'dash' ? 4.2 : h.rig.range;
    const [lo, hi] = style === 'melee' ? [BOSS_R + 0.4, BOSS_R + 2.2] : style === 'dash' ? [2.8, 6] : [4.2, 9];
    const d = Math.hypot(pos.x - bp.x, pos.z - bp.z);
    const sees = style === 'melee' || this.navHero.los(pos.x, pos.z, bp.x, bp.z);
    const inRange = d >= lo && d <= hi && sees;
    if (this.now < h.holdUntil) {
      if (!h.moving) h.target.copy(pos);
      return;
    }
    const due = this.now > h.repositionAt;
    if (inRange && !due && !h.moving) {
      h.target.copy(pos);
      return;
    }
    if (h.moving && !due && h.target.distanceTo(pos) > 0.3) {
      // a caminho: se o boss andou, ajusta o destino mantendo o ângulo
      const slot = this.slotAt(h, h.slotAngle, want);
      if (slot.distanceTo(h.target) > 1) h.target.copy(slot);
      return;
    }
    if (inRange && !due) return;
    // escolhe um ângulo novo: perto do atual, ou deslocado para o lado (kiting)
    const cur = Math.atan2(pos.z - bp.z, pos.x - bp.x);
    const kite = inRange ? (Math.random() < 0.5 ? -1 : 1) * (0.5 + Math.random() * 0.6) : 0;
    let best: THREE.Vector3 | null = null;
    let bestScore = -Infinity;
    for (let k = 0; k < 7; k++) {
      const a = cur + kite + (k === 0 ? 0 : (k % 2 ? 1 : -1) * Math.ceil(k / 2) * 0.45);
      const slot = this.slotAt(h, a, want);
      const clear = style === 'melee' || this.navHero.los(slot.x, slot.z, bp.x, bp.z);
      const crowd = [...this.heroes.values()].filter((o) => o !== h && o.target.distanceTo(slot) < 1.1).length;
      const score = (clear ? 2 : 0) - crowd * 1.5 - Math.abs(Math.hypot(slot.x - bp.x, slot.z - bp.z) - want) - k * 0.1;
      if (score > bestScore) {
        bestScore = score;
        best = slot;
        h.slotAngle = a;
      }
    }
    if (best) h.target.copy(best);
    h.repositionAt = this.now + (style === 'melee' ? 10 + Math.random() * 8 : 6 + Math.random() * 6);
  }

  private slotAt(h: Hero, angle: number, dist: number) {
    if (Number.isNaN(angle)) angle = Math.atan2(h.actor.root.position.z - this.bossPos.z, h.actor.root.position.x - this.bossPos.x);
    const p = new THREE.Vector3(this.bossPos.x + Math.cos(angle) * dist, 0, this.bossPos.z + Math.sin(angle) * dist);
    return this.navHero.nearestFree(p);
  }

  private desiredPose(h: Hero): Pose {
    if (h.override) return 'standing';
    return h.data.status === 'idle' ? 'sitting' : h.data.status === 'done' ? 'lying' : 'standing';
  }

  private updateHero(h: Hero, dt: number) {
    const a = h.actor;
    a.update(dt);
    this.ailmentTick(h, dt);
    const pos = a.root.position;
    const locked = this.now < h.lockUntil;
    const s = h.data.status;
    if (s === 'working' && !locked) this.combatGoal(h);
    const goal = h.override?.pos ?? h.target;
    const toGoal = goal.clone().sub(pos).setY(0);
    const dist = toGoal.length();
    const fighting = s === 'working' && !h.override && !this.bossDown;

    if (dist > 0.18 && !locked) {
      // Para andar, primeiro levanta.
      if (h.pose !== 'standing') {
        const anim = h.pose === 'sitting' ? 'Sit_Floor_StandUp' : 'Lie_StandUp';
        h.pose = 'standing';
        h.lockUntil = this.now + a.duration(anim) * 0.85;
        a.play(anim, { once: true, then: 'Idle' });
        return;
      }
      if ((!h.path.length || h.pathGoal.distanceTo(goal) > 0.5) && this.now > h.repathAt) {
        h.path = this.navHero.path(pos, goal);
        if (!h.path.length) h.path = [goal.clone()];
        h.pathGoal.copy(goal);
        h.repathAt = this.now + 0.3;
      }
      const next = h.path[0] ?? goal;
      const dir = next.clone().sub(pos).setY(0);
      const len = dir.length();
      // no combate, de perto, anda de lado ou de costas sem tirar os olhos do boss
      const strafe = fighting && dist < 4;
      const speed = strafe ? STRAFE_SPEED : dist < 1.2 ? 2.4 : RUN_SPEED;
      if (len > 0.001) pos.addScaledVector(dir.normalize(), Math.min(len, speed * dt));
      if (len < 0.15) h.path.shift();
      h.moving = true;
      if (strafe) {
        const bp = this.bossPos;
        h.facing = Math.atan2(bp.x - pos.x, bp.z - pos.z);
        const rel = ((Math.atan2(dir.x, dir.z) - h.facing + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
        a.play(Math.abs(rel) < Math.PI / 4 ? 'Walking_A' : Math.abs(rel) > (Math.PI * 3) / 4 ? 'Walking_Backwards' : rel > 0 ? 'Running_Strafe_Left' : 'Running_Strafe_Right', { fade: 0.15 });
      } else {
        h.facing = Math.atan2(dir.x, dir.z);
        a.play(dist > 1.2 ? 'Running_A' : 'Walking_A', { fade: 0.15 });
      }
    } else if (h.moving && !locked) {
      h.moving = false;
      h.path = [];
      this.arrive(h);
    } else if (fighting && !h.moving && h.pose === 'standing') {
      // parado lutando: acompanha o boss com o olhar
      const bp = this.bossPos;
      h.facing = Math.atan2(bp.x - pos.x, bp.z - pos.z);
    }
    // gira suavemente para a direção desejada
    const turn = ((h.facing - a.root.rotation.y + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
    a.root.rotation.y += turn * Math.min(1, dt * 9);

    if (h.moving || locked) return;
    if (s === 'working' && this.now > h.stunUntil && !this.bossDown && !h.override) {
      if (h.dmgQueue.length && this.now > h.nextAttack - 2.4) this.attack(h, h.data.lastTool, h.dmgQueue.shift());
      else if (h.pending > 0 && this.now > h.nextAttack - 2.2) {
        h.pending--;
        this.attack(h, h.data.lastTool);
      } else if (this.now > h.nextAttack) this.attack(h, Math.random() < 0.5 ? h.data.lastTool : undefined);
    } else if (s !== 'done' && h.dmgQueue.length && h.pose === 'standing' && this.now > h.nextAttack && !this.bossDown) {
      // dano chegou com o herói fora de combate (ex.: esperando você): ataca de onde está
      this.attack(h, h.data.lastTool, h.dmgQueue.shift());
    }
    if (h.data.mana !== null && h.data.mana < 0.15 && s !== 'done' && this.now > h.nextGasp) {
      h.nextGasp = this.now + 4 + Math.random() * 2;
      floatText(this.scene, this.heroHead(h), 'ufa…', 'is-gasp');
    }
    if (s === 'done' && this.now > h.nextZ) {
      h.nextZ = this.now + 2.4 + Math.random() * 1.5;
      floatText(this.scene, this.heroHead(h).add(new THREE.Vector3(0.3, -0.8, 0)), 'z', 'is-z');
    }
  }

  /** Heróis não se sobrepõem nem entram no boss. */
  private separate() {
    const list = [...this.heroes.values()];
    const bp = this.boss && !this.bossDown ? this.bossPos : null;
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (a.pose !== 'standing' || this.now < a.lockUntil) continue;
      const p = a.actor.root.position;
      const push = new THREE.Vector3();
      for (let j = 0; j < list.length; j++) {
        if (i === j || list[j].pose === 'lying') continue;
        const q = list[j].actor.root.position;
        const dx = p.x - q.x;
        const dz = p.z - q.z;
        const d = Math.hypot(dx, dz);
        if (d < 0.55 && d > 0.0001) push.add(new THREE.Vector3(dx / d, 0, dz / d).multiplyScalar((0.55 - d) * 0.25));
      }
      if (bp) {
        const dx = p.x - bp.x;
        const dz = p.z - bp.z;
        const d = Math.hypot(dx, dz);
        const min = BOSS_R + 0.35;
        if (d < min && d > 0.0001) push.add(new THREE.Vector3(dx / d, 0, dz / d).multiplyScalar((min - d) * 0.5));
      }
      if (push.lengthSq() < 1e-6) continue;
      const nx = p.x + push.x;
      const nz = p.z + push.z;
      if (this.navHero.free(nx, nz)) p.set(nx, p.y, nz);
    }
  }

  /** Chegou ao destino: vira para o foco e assume a postura do status. */
  private arrive(h: Hero) {
    if (h.override) return h.override.onArrive();
    const pos = h.actor.root.position;
    const s = h.data.status;
    const focus = s === 'idle' ? CAMP : s === 'done' ? pos.clone().add(new THREE.Vector3(1, 0, 1)) : s === 'waiting' ? WAYSTONE : this.bossPos;
    h.facing = Math.atan2(focus.x - pos.x, focus.z - pos.z);
    const pose = this.desiredPose(h);
    if (pose === 'sitting') {
      h.pose = 'sitting';
      h.lockUntil = this.now + h.actor.duration('Sit_Floor_Down');
      h.actor.play('Sit_Floor_Down', { once: true, then: 'Sit_Floor_Idle' });
    } else if (pose === 'lying') {
      h.pose = 'lying';
      h.lockUntil = this.now + h.actor.duration('Lie_Down');
      h.actor.play('Lie_Down', { once: true, then: 'Lie_Idle' });
    } else {
      h.actor.play(s === 'working' ? h.rig.combatIdle : 'Idle');
      h.nextAttack = Math.max(h.nextAttack, this.now + 0.3 + Math.random() * 0.6);
    }
  }

  private heroChest(h: Hero) {
    return h.actor.root.position.clone().add(new THREE.Vector3(0, h.actor.height * h.scale * 0.6, 0));
  }

  private heroHead(h: Hero) {
    return h.actor.root.position.clone().add(new THREE.Vector3(0, h.actor.height * h.scale + 0.9, 0));
  }

  // ---------------- combate dos heróis ----------------

  /** dmg = tokens reais; sem dmg o golpe é só ambiente (mostra a ferramenta, sem número). */
  attack(h: Hero, label?: string, dmg?: number) {
    const rig = h.rig;
    const anim = rig.attacks[Math.floor(Math.random() * rig.attacks.length)];
    const speed = 1.15;
    const dur = h.actor.duration(anim) / speed;
    h.nextAttack = this.now + dur + 1.6 + Math.random() * 2.4;
    const bp = this.bossPos;
    h.facing = Math.atan2(bp.x - h.actor.root.position.x, bp.z - h.actor.root.position.z);

    if (rig.style === 'dash') return this.assassinate(h, label, dmg);

    h.lockUntil = this.now + dur;
    h.actor.play(anim, { once: true, speed, then: rig.combatIdle, fade: 0.12 });
    const impact = rig.style === 'melee' ? 0.45 : rig.style === 'ranged' ? 0.3 : 0.5;
    this.after(dur * impact, () => {
      if (!this.heroes.has(h.data.id)) return;
      if (rig.style === 'melee') {
        const at = this.bossChest().lerp(this.heroChest(h), 0.25);
        this.fx.slash(at, rig.fx, h.facing);
        this.hitBoss(dmg, label);
      } else if (rig.style === 'ranged') {
        this.fx.bolt(this.heroChest(h), () => this.bossChest(), rig.fx).then(() => this.hitBoss(dmg, label));
      } else if (anim === 'Spellcast_Summon') {
        this.fx.pillar(this.bossPos, rig.fx, 7, 1);
        this.after(0.5, () => this.hitBoss(dmg, label, 'is-necro'));
      } else {
        this.fx.projectile(this.heroChest(h).add(new THREE.Vector3(0, 0.4, 0)), () => this.bossChest(), rig.fx, { size: anim === 'Spellcast_Long' ? 0.38 : 0.24 }).then(() =>
          this.hitBoss(dmg, label),
        );
      }
    });
  }

  /** Assassino: avança correndo, dois golpes com as facas (às vezes crítico) e recua com uma esquiva. */
  private assassinate(h: Hero, label: string | undefined, dmg: number | undefined) {
    const a = h.actor;
    const home = a.root.position.clone();
    const toHero = home.clone().sub(this.bossPos).setY(0).normalize();
    const strike = this.bossPos.clone().addScaledVector(toHero, BOSS_R + 0.65).setY(0);
    const crit = Math.random() < 0.3;
    const total = 0.35 + a.duration('Dualwield_Melee_Attack_Slice') * 0.9 + 0.5 + 0.4;
    h.lockUntil = this.now + total;
    a.play('Running_B', { speed: 1.6 });
    this.tween(0.35, (t) => a.root.position.lerpVectors(home, strike, t), () => {
      a.play('Dualwield_Melee_Attack_Slice', { once: true, speed: 1.3 });
      this.after(0.25, () => this.fx.slash(this.bossChest().lerp(this.heroChest(h), 0.3).add(new THREE.Vector3(0, -0.4, 0)), 0xff4d6d, h.facing));
      this.after(0.5, () => {
        this.fx.slash(this.bossChest().lerp(this.heroChest(h), 0.3), 0xff4d6d, h.facing + 1);
        this.hitBoss(dmg, crit ? 'CRÍTICO!' : label, crit ? 'is-crit' : '');
      });
      this.after(0.85, () => {
        a.play('Dodge_Backward', { once: true, speed: 1.4 });
        this.tween(0.5, (t) => a.root.position.lerpVectors(strike, home, t), () => a.play(h.rig.combatIdle));
      });
    });
  }

  private tween(seconds: number, step: (t: number) => void, done?: () => void) {
    let t = 0;
    this.fx.add((dt) => {
      t = Math.min(1, t + dt / seconds);
      step(1 - (1 - t) * (1 - t));
      if (t < 1) return true;
      done?.();
      return false;
    });
  }

  /** Reação a um golpe do boss: paladino pode bloquear, assassino pode esquivar, os demais cambaleiam. */
  private heroHit(h: Hero, effect: string, color: number, ailment?: [Ailment, number]) {
    // O golpe pode chegar depois que o herói saiu do combate (foi descansar, terminou).
    if (!this.heroes.has(h.data.id) || h.data.status !== 'working' || h.moving) return;
    const head = this.heroHead(h);
    const a = h.actor;
    if (h.pose !== 'standing') {
      a.flash(color, 0.2);
      if (ailment) this.applyAilment(h, ailment[0], ailment[1]);
      return floatText(this.scene, head, effect, 'is-hurt');
    }
    if (h.data.cls === 'paladin' && Math.random() < 0.4) {
      a.play('Block_Hit', { once: true, then: h.rig.combatIdle, fade: 0.08 });
      h.lockUntil = this.now + 0.6;
      this.fx.burst(this.heroChest(h).add(new THREE.Vector3(0.3, 0, 0)), [0xffe680, 0xffffff], 24, 3);
      return floatText(this.scene, head, 'bloqueou!', 'is-block');
    }
    if (h.data.cls === 'assassin' && Math.random() < 0.4) {
      a.play(Math.random() < 0.5 ? 'Dodge_Left' : 'Dodge_Right', { once: true, then: h.rig.combatIdle, fade: 0.08 });
      h.lockUntil = this.now + 0.7;
      return floatText(this.scene, head, 'esquivou!', 'is-dodge');
    }
    if (ailment?.[0] !== 'freeze') a.play(Math.random() < 0.5 ? 'Hit_A' : 'Hit_B', { once: true, then: h.data.status === 'working' ? h.rig.combatIdle : 'Idle', fade: 0.08 });
    a.flash(color, 0.25);
    h.lockUntil = this.now + 0.7;
    h.stunUntil = this.now + 1.4;
    h.nextAttack = Math.max(h.nextAttack, h.stunUntil + 0.4);
    if (ailment) this.applyAilment(h, ailment[0], ailment[1]);
    floatText(this.scene, head, effect, 'is-hurt');
  }

  /** Aplica um efeito de status: segura o herói e mostra o efeito enquanto durar. */
  private applyAilment(h: Hero, kind: Ailment, seconds: number) {
    this.clearAilment(h);
    const until = this.now + seconds;
    let fx: THREE.Object3D | undefined;
    if (kind === 'freeze') {
      // bloco de gelo e animação parada
      const block = new THREE.Mesh(
        new THREE.BoxGeometry(1.1, h.actor.height * 1.05, 1.1),
        new THREE.MeshStandardMaterial({ color: 0xbfeaff, transparent: true, opacity: 0.45, roughness: 0.1, emissive: 0x2a6a9a, emissiveIntensity: 0.4 }),
      );
      block.position.y = (h.actor.height * 1.05) / 2;
      h.actor.root.add(block);
      h.actor.setSpeed(0);
      fx = block;
    } else if (kind === 'root') {
      // espinhos presos aos pés
      const roots = new THREE.Group();
      const mat = new THREE.MeshStandardMaterial({ color: 0x3f6a2a, flatShading: true });
      for (let i = 0; i < 6; i++) {
        const a = (i / 6) * Math.PI * 2;
        const thorn = new THREE.Mesh(new THREE.ConeGeometry(0.06, 0.7, 4), mat);
        thorn.position.set(Math.cos(a) * 0.35, 0.3, Math.sin(a) * 0.35);
        thorn.rotation.set(Math.sin(a) * 0.5, 0, -Math.cos(a) * 0.5);
        roots.add(thorn);
      }
      h.actor.root.add(roots);
      fx = roots;
    }
    h.ailment = { kind, until, fx };
    h.stunUntil = Math.max(h.stunUntil, until);
    h.lockUntil = Math.max(h.lockUntil, kind === 'freeze' || kind === 'root' ? until : this.now + 0.7);
    h.nextAttack = Math.max(h.nextAttack, until + 0.3);
  }

  private clearAilment(h: Hero) {
    if (!h.ailment) return;
    if (h.ailment.fx) {
      h.ailment.fx.removeFromParent();
      h.ailment.fx.traverse((o) => {
        const m = o as THREE.Mesh;
        m.geometry?.dispose();
        (m.material as THREE.Material | undefined)?.dispose();
      });
    }
    if (h.ailment.kind === 'freeze') {
      h.actor.setSpeed(1);
      this.fx.burst(this.heroChest(h), [0xffffff, 0xbfeaff], 30, 4); // o gelo estilhaça
    }
    h.ailment = undefined;
  }

  /** Partículas do efeito de status, a cada quadro. */
  private ailmentTick(h: Hero, dt: number) {
    const ail = h.ailment;
    if (!ail) return;
    if (this.now > ail.until) return this.clearAilment(h);
    if (Math.random() > dt * 30) return;
    const chest = this.heroChest(h);
    const head = this.heroHead(h).add(new THREE.Vector3(0, -0.7, 0));
    switch (ail.kind) {
      case 'burn':
        this.fx.sparks.emit(chest, { color: [0xff6a1a, 0xffe066], count: 2, speed: 0.7, dir: new THREE.Vector3(0, 2, 0), spread: 0.3, life: 0.5, size: 0.35, area: new THREE.Vector3(0.25, 0.4, 0.25) });
        break;
      case 'poison':
        this.fx.sparks.emit(chest, { color: [0x7dff6a, 0xc8ff9a], count: 1, speed: 0.5, dir: new THREE.Vector3(0, 1.5, 0), spread: 0.2, life: 0.9, size: 0.2, area: new THREE.Vector3(0.3, 0.4, 0.3) });
        break;
      case 'curse':
        this.fx.smoke.emit(chest, { color: [0x5a2a8a, 0x2a1040], count: 1, speed: 0.4, dir: new THREE.Vector3(0, 1, 0), spread: 0.3, life: 1, size: 0.6, shrink: false });
        break;
      case 'blind':
        this.fx.smoke.emit(head, { color: 0xd9a25a, count: 1, speed: 0.6, spread: 0.6, life: 0.6, size: 0.35, shrink: false });
        break;
      case 'stun': {
        // estrelinhas girando sobre a cabeça
        const a = this.now * 6;
        this.fx.sparks.emit(head.clone().add(new THREE.Vector3(Math.cos(a) * 0.4, 0.3, Math.sin(a) * 0.4)), { color: 0xffe066, count: 1, speed: 0.05, life: 0.3, size: 0.25 });
        break;
      }
      case 'freeze':
        this.fx.sparks.emit(chest, { color: 0xffffff, count: 1, speed: 0.2, life: 0.5, size: 0.15, area: new THREE.Vector3(0.5, 0.8, 0.5) });
        break;
    }
  }

  /** Erro numa ferramenta: o boss lança um orbe sombrio no herói. */
  private bossCounter(h: Hero) {
    if (!this.boss || this.bossDown || h.data.status !== 'working') return;
    this.boss.play('Spellcast_Shoot', { once: true, then: 'Idle_Combat' });
    this.fx.projectile(this.bossChest(), () => this.heroChest(h), 0xb05cff, { speed: 9 }).then(() => this.heroHit(h, 'erro!', 0xb05cff));
  }

  private levelUp(h: Hero, level: number) {
    this.fx.aura(h.actor.root, { height: h.actor.height * h.scale, level });
    if (h.pose === 'standing' && !h.moving) {
      h.lockUntil = this.now + 2;
      h.actor.play('Cheer', { once: true, then: h.data.status === 'working' ? h.rig.combatIdle : 'Idle' });
    }
  }

  /** Sessão compactada: luz azul e a mana volta. */
  private meditate(h: Hero) {
    this.fx.pillar(h.actor.root.position, 0x4aa8ff, 5, 1.6);
    floatText(this.scene, this.heroHead(h), 'meditou! +mana', 'is-mana');
    if (h.pose === 'standing' && !h.moving && h.actor.has('Spellcast_Raise')) {
      h.lockUntil = this.now + 1.4;
      h.actor.play('Spellcast_Raise', { once: true, then: h.data.status === 'working' ? h.rig.combatIdle : 'Idle' });
    }
  }

  // ---------------- interação ----------------

  private setPointer(e: PointerEvent | MouseEvent) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointer.set(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(this.pointer, this.camera);
  }

  private pick(e: PointerEvent) {
    this.setPointer(e);
    const hits = this.raycaster.intersectObjects([...this.heroes.values()].map((h) => h.hit), false);
    return hits[0]?.object.userData.heroId as string | undefined;
  }

  private groundAt(e: PointerEvent | MouseEvent) {
    this.setPointer(e);
    return this.raycaster.ray.intersectPlane(this.groundPlane, new THREE.Vector3()) ?? new THREE.Vector3();
  }

  private onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    this.drag = { x: e.clientX, y: e.clientY, ground: this.groundAt(e), pan: this.pan.clone(), moved: false };
  };

  private onPointerMove = (e: PointerEvent) => {
    const d = this.drag;
    if (d && e.buttons & 1) {
      if (!d.moved && Math.hypot(e.clientX - d.x, e.clientY - d.y) > 6) {
        d.moved = true;
        this.renderer.domElement.setPointerCapture(e.pointerId);
        this.renderer.domElement.style.cursor = 'grabbing';
      }
      if (d.moved) {
        // o ponto do chão agarrado fica sob o cursor
        const delta = d.ground.clone().sub(this.groundAt(e));
        this.pan.add(delta);
        this.camFocus.add(delta);
        this.applyCamera();
        this.lastInteract = this.now;
      }
      return;
    }
    const id = this.pick(e);
    this.renderer.domElement.style.cursor = id ? 'pointer' : 'grab';
    for (const h of this.heroes.values()) {
      const hovered = h.data.id === id;
      if (hovered !== h.hovered) {
        h.hovered = hovered;
        this.decorate(h, this.data_?.selectedId ?? null);
      }
    }
  };

  private onPointerUp = (e: PointerEvent) => {
    const d = this.drag;
    this.drag = undefined;
    this.renderer.domElement.style.cursor = '';
    if (d && !d.moved && e.button === 0) this.bridge.onSelect(this.pick(e) ?? null);
  };

  private onPointerLeave = () => {
    if (this.drag && !this.drag.moved) this.drag = undefined;
  };

  private onWheel = (e: WheelEvent) => {
    e.preventDefault();
    this.userZoom = THREE.MathUtils.clamp(this.userZoom * Math.exp(e.deltaY * 0.0012), 0.45, 1.8);
    this.lastInteract = this.now;
  };

  private onDblClick = () => {
    this.userZoom = 1;
    this.pan.set(0, 0, 0);
  };

  // ---------------- minimapa ----------------

  private static MAP = { w: 196, h: 116, s: 5.4 };

  /** Converte mundo → pixel do minimapa (mesma orientação da tela). */
  private mapXY(p: { x: number; z: number }) {
    const { w, h, s } = ArenaWorld.MAP;
    const u = (p.x - p.z) / Math.SQRT2;
    const v = (-p.x - p.z) / Math.SQRT2;
    const cu = (FIELD.u0 + FIELD.u1) / 2;
    const cv = (FIELD.v0 + FIELD.v1) / 2;
    return [w / 2 + (u - cu) * s, h / 2 - (v - cv) * s] as const;
  }

  private onMapClick = (e: PointerEvent) => {
    e.stopPropagation();
    const rect = this.hud.map.getBoundingClientRect();
    const { w, h, s } = ArenaWorld.MAP;
    const px = ((e.clientX - rect.left) / rect.width) * w;
    const py = ((e.clientY - rect.top) / rect.height) * h;
    const u = (px - w / 2) / s + (FIELD.u0 + FIELD.u1) / 2;
    const v = -(py - h / 2) / s + (FIELD.v0 + FIELD.v1) / 2;
    this.pan.copy(iso(u, v).sub(this.autoFocus));
    this.lastInteract = this.now;
  };

  private drawMinimap() {
    const c = this.hud.map;
    const ctx = c.getContext('2d');
    if (!ctx) return;
    const { w, h, s } = ArenaWorld.MAP;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (c.width !== w * dpr) {
      c.width = w * dpr;
      c.height = h * dpr;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const dot = (p: { x: number; z: number }, r: number, color: string, stroke?: string) => {
      const [x, y] = this.mapXY(p);
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      if (stroke) {
        ctx.strokeStyle = stroke;
        ctx.lineWidth = 1;
        ctx.stroke();
      }
    };
    // campo e arena
    const [fx0, fy0] = [w / 2 + (FIELD.u0 - (FIELD.u0 + FIELD.u1) / 2) * s, h / 2 - (FIELD.v1 - (FIELD.v0 + FIELD.v1) / 2) * s];
    ctx.fillStyle = 'rgba(255,255,255,0.05)';
    ctx.fillRect(fx0, fy0, (FIELD.u1 - FIELD.u0) * s, (FIELD.v1 - FIELD.v0) * s);
    dot(ARENA_C, ARENA_R * s, 'rgba(255,255,255,0.09)', 'rgba(255,255,255,0.25)');
    for (const o of this.obstacles) if (o.alive) dot(o, Math.max(1.6, o.r * s * 0.9), 'rgba(170,170,185,0.75)');
    dot(CAMP, 3, '#ff9a3c');
    dot(WAYSTONE, 3, '#ffd23f');
    dot(TENT, 3, '#b07a5a');
    for (const l of this.loot) if (l.landed) dot(l.pos, 1.6, `#${RARITY[l.rarity].color.toString(16).padStart(6, '0')}`);
    if (this.boss && !this.bossDown) dot(this.bossPos, 4.5 + Math.sin(this.now * 6) * 0.8, '#ff3a2a', '#ffb0a0');
    for (const hero of this.heroes.values()) {
      const waiting = hero.data.status === 'waiting';
      const color = waiting ? (Math.sin(this.now * 8) > 0 ? '#ffd23f' : '#fff') : `#${PROVIDER_RING[hero.data.provider].toString(16).padStart(6, '0')}`;
      dot(hero.actor.root.position, hero.data.id === this.data_?.selectedId ? 3.2 : 2.2, hero.data.status === 'done' ? 'rgba(200,200,200,0.4)' : color, hero.data.id === this.data_?.selectedId ? '#fff' : undefined);
    }
    // retângulo da câmera
    const [cx, cy] = this.mapXY(this.camFocus);
    const vw = this.camView * this.aspect * s;
    const vh = (this.camView / Math.sin(ELEV)) * s;
    ctx.strokeStyle = 'rgba(255,255,255,0.6)';
    ctx.lineWidth = 1;
    ctx.strokeRect(cx - vw / 2, cy - vh / 2, vw, vh);
  }

  // ---------------- HUD ----------------

  private buildHud() {
    const root = document.createElement('div');
    root.className = 'a3-hud';
    root.innerHTML = `
      <div class="a3-vignette"></div>
      <div class="a3-title"></div>
      <div class="a3-boss"><div class="a3-boss__el"></div><div class="a3-boss__name"></div><div class="a3-boss__track"><i></i></div><div class="a3-boss__hp"></div></div>
      <div class="a3-map"><canvas></canvas><span>arraste para mover · roda = zoom · duplo clique centraliza</span></div>
      <div class="a3-banner"></div>
      <div class="a3-fade"></div>`;
    this.host.appendChild(root);
    const q = (s: string) => root.querySelector(s) as HTMLElement;
    return {
      root,
      boss: q('.a3-boss') as HTMLDivElement,
      bar: q('.a3-boss__track i'),
      name: q('.a3-boss__name'),
      element: q('.a3-boss__el'),
      hp: q('.a3-boss__hp'),
      title: q('.a3-title'),
      banner: q('.a3-banner') as HTMLDivElement,
      fade: q('.a3-fade') as HTMLDivElement,
      map: q('.a3-map canvas') as HTMLCanvasElement,
    };
  }
}

/** Divide um ganho de tokens em até 3 golpes. */
function queueDamage(h: Hero, delta: number) {
  const parts = delta > 50_000 ? 3 : delta > 5_000 ? 2 : 1;
  for (let i = 0; i < parts; i++) h.dmgQueue.push(Math.round(delta / parts));
  // Fila longa demais (sessão muito ativa): junta o excedente no último golpe.
  while (h.dmgQueue.length > 6) {
    const extra = h.dmgQueue.shift()!;
    h.dmgQueue[0] += extra;
  }
}

function short(text: string, max: number) {
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}
