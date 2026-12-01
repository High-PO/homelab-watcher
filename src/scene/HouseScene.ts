import * as THREE from 'three';
import { GLTF, GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass';
import { Reflector } from 'three/examples/jsm/objects/Reflector';
import { config } from '@grafana/runtime';
import pkg from '../../package.json';
import { Strings } from '../i18n';
import { HouseModel, NodeInfo, RoomKey } from '../types';

/**
 * 집 도면 + 방 3개(서버실 복도 / 화장실 정면 / 햄스터 케이지)의 3D 장면.
 *
 * 모델은 blender/build.py 가 만든 glb 세 개를 불러온다.
 *  - props.glb: 랙, 화장실, 케이지, 고양이. 이름으로 찾아 복제하고, 드럼·쳇바퀴·표시창은 데이터로 움직인다.
 *  - house.glb: 집 도면의 바닥·벽·가구.
 *  - rooms.glb: 줌인 장면의 방 3개.
 *
 * 조명은 게임 엔진(Unity)과 같은 방식으로 나눈다.
 *  - 정적인 방(house, rooms): Blender 가 실제 조명으로 비춘 결과(직접광 + 간접광 + 소품 그림자)를
 *    텍스처에 구워 두었다(라이트맵). 여기서는 그 텍스처를 발광으로 보여 주고, 반사만 환경맵으로 더한다.
 *  - 움직이는 소품(props): 실시간 조명 + 그림자 + 환경 반사.
 *  - 후처리: HDR 로 그린 뒤 블룸(LED·화면·전등 번짐) → ACES 톤매핑 → 비네팅·필름 그레인.
 *  - 서버실 복도 바닥은 실시간 반사(Reflector), 낮 장면과 복도에는 떠다니는 먼지를 띄운다.
 *
 * React 는 오버레이(툴팁, 상세 패널)만 그리고, 이 클래스는 캔버스와 카메라 이동을 맡는다.
 * 데이터는 setModel() 로, 글자(방 이름)는 setLabels() 로 들어온다.
 */

export interface SceneEvents {
  onHover: (key: RoomKey | null) => void;
  onViewChange: (view: RoomKey | 'home', busy: boolean) => void;
  onNodeClick: (index: number) => void;
  onReady: () => void;
}

type View = RoomKey | 'home';

const LED_OK = 0x6dff9e;
const LED_ALT = 0x9c8bff;
const LED_WARN = 0xffb02e;
const LED_BAD = 0xff4d4d;
const LED_OFF = 0x101418;

const MODELS = `${config.appSubUrl ?? ''}/public/plugins/highpo-homelabwatcher-panel/static/models`;

/** 구운 텍스처는 (빛 / HEADROOM) 으로 담겨 있다. blender/build.py 의 HEADROOM 과 같아야 한다 */
const BAKE_HEADROOM = 2.0;

/** 장면마다 노출과 블룸 세기·문턱 (문턱은 선형 HDR 밝기 기준. LED 는 3.5, 구운 벽은 대개 1 아래) */
const LOOK: Record<View, { exposure: number; strength: number; radius: number; threshold: number }> = {
  home: { exposure: 0.22, strength: 0.45, radius: 0.4, threshold: 4.0 },
  server: { exposure: 1.0, strength: 0.75, radius: 0.45, threshold: 0.9 },
  litter: { exposure: 0.5, strength: 0.15, radius: 0.3, threshold: 3.0 },
  hamster: { exposure: 0.5, strength: 0.15, radius: 0.3, threshold: 3.0 },
};

/** 마지막 패스: ACES 톤매핑 + sRGB + 비네팅 + 아주 옅은 필름 그레인 */
const FinalShader = {
  uniforms: {
    tDiffuse: { value: null },
    exposure: { value: 0.95 },
    vignette: { value: 0.35 },
    time: { value: 0 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float exposure;
    uniform float vignette;
    uniform float time;
    varying vec2 vUv;
    vec3 rrtOdt(vec3 v) {
      vec3 a = v * (v + 0.0245786) - 0.000090537;
      vec3 b = v * (0.983729 * v + 0.4329510) + 0.238081;
      return a / b;
    }
    vec3 aces(vec3 c) {
      const mat3 inM = mat3(0.59719, 0.07600, 0.02840, 0.35458, 0.90834, 0.13383, 0.04823, 0.01566, 0.83777);
      const mat3 outM = mat3(1.60475, -0.10208, -0.00327, -0.53108, 1.10813, -0.07276, -0.07367, -0.00605, 1.07602);
      c *= exposure / 0.6;
      return clamp(outM * rrtOdt(inM * c), 0.0, 1.0);
    }
    vec3 toSRGB(vec3 c) {
      return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), c));
    }
    float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
    void main() {
      vec3 c = aces(texture2D(tDiffuse, vUv).rgb);
      float d = distance(vUv, vec2(0.5));
      c *= mix(1.0, smoothstep(0.85, 0.2, d), vignette);
      c = toSRGB(c);
      c += (hash(vUv * 1000.0 + time) - 0.5) * 0.012;
      gl_FragColor = vec4(c, 1.0);
    }`,
};

/** 반투명 거울 (Reflector 기본 셰이더는 불투명이라 투명도와 거리 감쇠를 더했다) */
const FloorMirrorShader = {
  uniforms: {
    color: { value: null },
    tDiffuse: { value: null },
    textureMatrix: { value: null },
    opacity: { value: 0.3 },
  },
  vertexShader: /* glsl */ `
    uniform mat4 textureMatrix;
    varying vec4 vUv;
    varying vec3 vWorld;
    void main() {
      vUv = textureMatrix * vec4(position, 1.0);
      vec4 w = modelMatrix * vec4(position, 1.0);
      vWorld = w.xyz;
      gl_Position = projectionMatrix * viewMatrix * w;
    }`,
  fragmentShader: /* glsl */ `
    uniform vec3 color;
    uniform sampler2D tDiffuse;
    uniform float opacity;
    varying vec4 vUv;
    varying vec3 vWorld;
    void main() {
      vec3 base = texture2DProj(tDiffuse, vUv).rgb;
      // 통로 가장자리로 갈수록 흐려진다
      float edge = smoothstep(1.6, 0.6, abs(vWorld.x));
      gl_FragColor = vec4(base * color, opacity * edge);
    }`,
};

/** 동그랗게 번지는 점 텍스처 (먼지) */
function dotTexture() {
  return canvasTex(64, 64, (g, w, h) => {
    const r = g.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, w / 2);
    r.addColorStop(0, 'rgba(255,255,255,1)');
    r.addColorStop(0.35, 'rgba(255,255,255,0.45)');
    r.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = r;
    g.fillRect(0, 0, w, h);
  });
}

interface Motes {
  points: THREE.Points;
  base: Float32Array;
  phase: Float32Array;
  min: THREE.Vector3;
  max: THREE.Vector3;
  speed: number;
}

// ---------------------------------------------------------------------------
// 텍스처 헬퍼 (글자판)
// ---------------------------------------------------------------------------

function canvasTex(w: number, h: number, draw: (g: CanvasRenderingContext2D, w: number, h: number) => void) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  draw(c.getContext('2d')!, w, h);
  const t = new THREE.CanvasTexture(c);
  t.encoding = THREE.sRGBEncoding;
  t.anisotropy = 4;
  return t;
}

function textTex(text: string, color: string, bg: string, w = 512, h = 96, font = '38px monospace') {
  return canvasTex(w, h, (g) => {
    g.fillStyle = bg;
    g.fillRect(0, 0, w, h);
    g.fillStyle = color;
    g.font = font;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.shadowColor = color;
    g.shadowBlur = 10;
    g.fillText(text, w / 2, h / 2 + 2);
  });
}

/** glb 를 불러온 뒤 그림자/투명 설정을 맞춘다 */
function prepare(root: THREE.Object3D) {
  root.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh) {
      return;
    }
    const mats = Array.isArray(m.material) ? m.material : [m.material];
    const transparent = mats.some((x) => x.transparent);
    m.castShadow = !transparent;
    m.receiveShadow = true;
    mats.forEach((x) => {
      if (x.transparent) {
        x.depthWrite = false;
      }
    });
  });
  return root;
}

/** 라이트맵은 (빛 / LIGHTMAP_HEADROOM) 으로 담겨 있다. blender/build.py 의 LIGHTMAP_HEADROOM 과 같아야 한다 */
const LIGHTMAP_HEADROOM = 8.0;

/**
 * 구운 방의 재질을 바꾼다. 두 가지가 있다.
 *  - 라이트맵 방(집·화장실·햄스터 방): glb 에 lm_<방이름> 판이 실려 온다. 가구는 원래 스캔 재질을 그대로 쓰고
 *    색 텍스처 × 라이트맵(두 번째 UV) 을 발광으로 그린다. 확산색은 검게 두어 실시간 조명이 두 번 비추지 않게 하고,
 *    반사(법선·거칠기·환경맵)와 실시간 조명의 하이라이트만 위에 더해진다.
 *  - 통째로 구운 방(서버실 복도): 색까지 구운 텍스처 한 장을 발광으로 보여 준다.
 */
function bakedLook(root: THREE.Object3D, envIntensity: number) {
  const lightmaps = new Map<string, THREE.Texture>();
  root.children
    .filter((c) => c.name.startsWith('lm_'))
    .forEach((c) => {
      const map = ((c as THREE.Mesh).material as THREE.MeshStandardMaterial).map;
      if (map) {
        lightmaps.set(c.name.slice(3), map);
      }
      c.removeFromParent();
    });
  for (const group of root.children) {
    const lm = lightmaps.get(group.name);
    // rt_*: 식물·책·쿠션처럼 잘게 쪼개진 스캔 에셋. 라이트맵 없이 실시간 조명을 받는다
    const realtime = group.name.startsWith('rt_');
    group.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) {
        return;
      }
      if (realtime) {
        const mats = Array.isArray(m.material) ? m.material : [m.material];
        mats.forEach((x) => ((x as THREE.MeshStandardMaterial).envMapIntensity = envIntensity * 2));
        m.castShadow = true;
        m.receiveShadow = true;
        return;
      }
      if (lm) {
        const mats = Array.isArray(m.material) ? m.material : [m.material];
        mats.forEach((x) => lightmapped(x as THREE.MeshStandardMaterial, lm, envIntensity));
      } else {
        const src = m.material as THREE.MeshStandardMaterial;
        m.material = new THREE.MeshStandardMaterial({
          name: src.name,
          color: 0x000000,
          emissive: 0xffffff,
          emissiveMap: src.map,
          emissiveIntensity: BAKE_HEADROOM,
          roughness: src.roughness,
          metalness: 0,
          envMapIntensity: envIntensity,
        });
        src.dispose();
      }
      m.castShadow = true;
      m.receiveShadow = false;
    });
  }
  return root;
}

function lightmapped(mat: THREE.MeshStandardMaterial, lm: THREE.Texture, envIntensity: number) {
  if (mat.userData.lightmapped) {
    return;
  }
  mat.userData.lightmapped = true;
  mat.envMapIntensity = envIntensity;
  // 스스로 빛나는 재질(전등갓, 창)은 그대로 둔다
  if (mat.emissive && mat.emissive.getHex() !== 0) {
    return;
  }
  mat.emissive.copy(mat.color);
  mat.emissiveMap = mat.map;
  mat.emissiveIntensity = LIGHTMAP_HEADROOM;
  mat.color.setRGB(0, 0, 0);
  // lightMap 을 걸어야 두 번째 UV(vUv2)와 샘플러가 셰이더에 생긴다. 세기는 0 (발광 쪽에서 직접 곱한다)
  mat.lightMap = lm;
  mat.lightMapIntensity = 0;
  mat.onBeforeCompile = (sh) => {
    sh.fragmentShader = sh.fragmentShader.replace(
      '#include <emissivemap_fragment>',
      '#include <emissivemap_fragment>\n totalEmissiveRadiance *= texture2D( lightMap, vUv2 ).rgb;'
    );
  };
  mat.customProgramCacheKey = () => 'lightmapped';
  mat.needsUpdate = true;
}

// ---------------------------------------------------------------------------
// 장면
// ---------------------------------------------------------------------------

interface Camera3 {
  pos: THREE.Vector3;
  look: THREE.Vector3;
  end?: THREE.Vector3;
}

interface Assets {
  props: THREE.Object3D;
  house: THREE.Object3D;
  rooms: THREE.Object3D;
}

export class HouseScene {
  private renderer: THREE.WebGLRenderer;
  private camera = new THREE.PerspectiveCamera(40, 1, 0.1, 200);
  private camLook = new THREE.Vector3();
  private fade: HTMLDivElement;
  private raf = 0;
  private t0 = performance.now();
  private disposed = false;
  private ready = false;
  private env: THREE.Texture;

  private scenes = {} as Record<View, THREE.Scene>;
  private views: Record<View, Camera3>;
  private approach: Record<RoomKey, Camera3>;
  private hoverables: THREE.Object3D[] = [];
  private houseRacks: THREE.Object3D[] = [];
  private hallRacks: THREE.Object3D[] = [];
  private hallTags: THREE.Mesh[] = [];
  private labels: THREE.Mesh[] = [];
  private litters: THREE.Object3D[] = [];
  private cages: THREE.Object3D[] = [];
  private cat?: THREE.Object3D;

  private current: View = 'home';
  private busy = false;
  private hovered: THREE.Object3D | null = null;
  private narrow = false;
  /** 세로로 긴 패널에서는 카메라를 뒤로 뺀다 (가로 시야가 좁아져 기기가 잘리므로) */
  private distScale = 1;
  private model?: HouseModel;
  private strings?: Strings;
  private ray = new THREE.Raycaster();
  private ndc = new THREE.Vector2();
  private reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  private composer: EffectComposer;
  private renderPass: RenderPass;
  private bloom: UnrealBloomPass;
  private finalPass: ShaderPass;
  private motes: Array<Motes & { view: View }> = [];
  private dot = dotTexture();
  private mirror?: Reflector;
  private bloomView?: View;

  constructor(container: HTMLElement, private events: SceneEvents) {
    this.renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.outputEncoding = THREE.sRGBEncoding;
    // 톤매핑은 마지막 패스(FinalShader)가 한다. 장면은 HDR(half float) 버퍼에 선형으로 그린다
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.domElement.style.display = 'block';
    container.appendChild(this.renderer.domElement);

    // 후처리: MSAA 4x HDR 버퍼 → 블룸 → 톤매핑
    const rt = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4 });
    this.composer = new EffectComposer(this.renderer, rt);
    this.renderPass = new RenderPass(new THREE.Scene(), this.camera);
    this.bloom = new UnrealBloomPass(new THREE.Vector2(256, 256), 0.5, 0.5, 0.8);
    this.finalPass = new ShaderPass(FinalShader);
    this.composer.addPass(this.renderPass);
    this.composer.addPass(this.bloom);
    this.composer.addPass(this.finalPass);

    // 반사·간접광: 방 모양 환경맵 (흰 플라스틱의 코팅, 금속 랙이 여기서 빛난다)
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.env = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    pmrem.dispose();

    this.fade = document.createElement('div');
    Object.assign(this.fade.style, {
      position: 'absolute', inset: '0', background: '#05070a', opacity: '0', pointerEvents: 'none', transition: 'opacity .35s ease',
    });
    container.appendChild(this.fade);

    this.views = {
      home: { pos: new THREE.Vector3(1.5, 17.5, 15.5), look: new THREE.Vector3(0, 0, -0.6) },
      server: { pos: new THREE.Vector3(0, 1.7, 5.5), look: new THREE.Vector3(0, 1.5, -10), end: new THREE.Vector3(0, 1.6, 2.2) },
      litter: { pos: new THREE.Vector3(0.9, 2.6, 8.4), look: new THREE.Vector3(0.9, 1.25, 0), end: new THREE.Vector3(0.7, 2.0, 6.3) },
      hamster: { pos: new THREE.Vector3(0.9, 3.0, 7.0), look: new THREE.Vector3(0.9, 0.8, 0), end: new THREE.Vector3(0.6, 2.3, 5.0) },
    };
    this.approach = {
      server: { pos: new THREE.Vector3(-7.2, 1.3, -3.2), look: new THREE.Vector3(-7.2, 1.1, -5.4) },
      litter: { pos: new THREE.Vector3(5.6, 1.3, -1.0), look: new THREE.Vector3(7.4, 0.9, -1.5) },
      hamster: { pos: new THREE.Vector3(-1.2, 1.6, -2.6), look: new THREE.Vector3(-1.2, 1.1, -4.6) },
    };
    this.camera.position.copy(this.views.home.pos);
    this.camLook.copy(this.views.home.look);
    this.camera.lookAt(this.camLook);

    const el = this.renderer.domElement;
    el.addEventListener('pointermove', this.onPointerMove);
    el.addEventListener('pointerleave', this.onPointerLeave);
    el.addEventListener('click', this.onClick);

    this.load()
      .then((a) => {
        if (this.disposed) {
          return;
        }
        this.scenes = { home: this.buildHouse(a), server: this.buildHall(a), litter: this.buildBath(a), hamster: this.buildDen(a) };
        this.ready = true;
        if (this.model) {
          this.setModel(this.model);
        }
        if (this.strings) {
          this.setLabels(this.strings);
        }
        this.events.onReady();
        this.raf = requestAnimationFrame(this.frame);
      })
      .catch((e) => console.error('[highpo-homelabwatcher-panel] 모델을 불러오지 못했습니다', e));
  }

  private async load(): Promise<Assets> {
    const loader = new GLTFLoader();
    loader.setMeshoptDecoder(MeshoptDecoder);
    const get = (name: string) =>
      new Promise<GLTF>((res, rej) => loader.load(`${MODELS}/${name}?v=${pkg.version}`, res, undefined, rej));
    const [props, house, rooms] = await Promise.all([get('props.glb'), get('house.glb'), get('rooms.glb')]);
    // 밤 장면의 집은 반사를 아주 약하게 (환경맵이 밝은 방이라 바닥이 하얗게 뜬다)
    return { props: prepare(props.scene), house: bakedLook(house.scene, 0.12), rooms: bakedLook(rooms.scene, 0.3) };
  }

  // ---- 소품 복제 -----------------------------------------------------------

  private part(a: Assets, name: string): THREE.Object3D {
    const src = a.props.getObjectByName(name) ?? a.rooms.getObjectByName(name) ?? a.house.getObjectByName(name);
    if (!src) {
      throw new Error(`모델에 ${name} 이 없습니다`);
    }
    // 위치·크기는 그대로 둔다: meshopt 양자화가 메시 노드의 scale/translation 에 복원값을 넣는다.
    // 소품 루트는 원점의 빈 노드라 복제한 뒤 코드에서 옮기면 된다.
    return src.clone(true);
  }

  private makeRack(a: Assets) {
    const g = this.part(a, 'rack');
    // LED 는 데이터(노드 상태)로 깜빡여야 해서 코드로 그린다
    // 색에 3.5 를 곱해 HDR 로 밝힌다 → 블룸이 번지게 한다
    const ledMat = new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false });
    ledMat.color.setScalar(3.5);
    const leds = new THREE.InstancedMesh(new THREE.PlaneGeometry(0.05, 0.03), ledMat, 48);
    const m4 = new THREE.Matrix4();
    let k = 0;
    for (let r = 0; r < 16; r++) {
      for (let c = 0; c < 3; c++) {
        m4.makeTranslation(-0.3 + c * 0.08, 0.2 + r * 0.115, 0.475);
        leds.setMatrixAt(k, m4);
        leds.setColorAt(k, new THREE.Color(Math.random() < 0.85 ? LED_OK : LED_ALT));
        k++;
      }
    }
    g.add(leds);
    g.userData.leds = leds;
    return g;
  }

  private makeLitter(a: Assets) {
    const g = this.part(a, 'litter');
    g.userData.drum = g.getObjectByName('litter_drum');
    const screen = g.getObjectByName('litter_screen') as THREE.Mesh;
    // 표시창은 화장실마다 따로 글자를 그린다 (빛나는 화면이라 조명을 받지 않는 재질)
    screen.material = new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false });
    (screen.material as THREE.MeshBasicMaterial).color.setScalar(1.8);
    g.userData.screen = screen;
    return g;
  }

  private makeCage(a: Assets, scale = 1) {
    const g = this.part(a, 'cage');
    g.userData.wheel = g.getObjectByName('cage_wheel');
    g.userData.ham = g.getObjectByName('cage_hamster');
    g.userData.hamY = (g.userData.ham as THREE.Object3D).position.y;
    // 얇은 유리는 반사를 줄인다 (환경맵이 밝은 방이라 그대로면 케이지가 뿌옇게 보인다)
    g.traverse((o) => {
      const mm = (o as THREE.Mesh).material as THREE.MeshStandardMaterial | undefined;
      if (mm?.transparent && 'envMapIntensity' in mm) {
        mm.envMapIntensity = 0.15;
      }
    });
    g.scale.setScalar(scale);
    return g;
  }

  private nightLights(s: THREE.Scene) {
    s.environment = this.env;
    s.add(new THREE.HemisphereLight(0xbfd4ff, 0x1a1410, 0.35));
  }

  // ---- 장면 구성 -----------------------------------------------------------

  private buildHouse(a: Assets) {
    const s = new THREE.Scene();
    s.background = new THREE.Color(0x0b0e13);
    s.fog = new THREE.Fog(0x0b0e13, 30, 60);
    this.nightLights(s);
    const moon = new THREE.DirectionalLight(0xcfe0ff, 0.9);
    moon.position.set(-8, 16, 10);
    moon.castShadow = true;
    moon.shadow.mapSize.set(2048, 2048);
    moon.shadow.bias = -0.0005;
    moon.shadow.normalBias = 0.02;
    Object.assign(moon.shadow.camera, { left: -14, right: 14, top: 12, bottom: -12 });
    s.add(moon);
    // 바닥·벽·가구는 구운 라이트맵 (소품 그림자와 스탠드 불빛이 이미 들어 있다)
    s.add(this.part(a, 'house'));
    this.addRealtime(s, a.house, 'house');

    // 스탠드 불빛 (전등갓은 모델에서 발광 재질)
    const lamp = new THREE.PointLight(0xffb86b, 1.6, 12, 2);
    lamp.position.set(4.6, 2.3, 4.8);
    lamp.castShadow = true;
    lamp.shadow.mapSize.set(1024, 1024);
    lamp.shadow.bias = -0.002;
    s.add(lamp);

    // 홈랩 랙
    const server = new THREE.Group();
    [-8.4, -7.2, -6.0].forEach((x) => {
      const r = this.makeRack(a);
      r.position.set(x, 0, -5.2);
      server.add(r);
      this.houseRacks.push(r);
    });
    const glow = new THREE.PointLight(0x8f7dff, 1.6, 7, 2);
    glow.position.set(-7.2, 1.8, -4.2);
    server.add(glow);
    server.userData = { key: 'server' };
    s.add(server);
    this.hoverables.push(server);

    // 햄스터 케이지 (받침장은 house 모델에 있다: 상판 y=0.7)
    const cage = this.makeCage(a, 1);
    cage.position.set(-1.2, 0.7, -4.6);
    cage.userData.key = 'hamster';
    s.add(cage);
    this.cages.push(cage);
    this.hoverables.push(cage);

    // 화장실
    const litter = this.makeLitter(a);
    litter.position.set(7.4, 0, -1.4);
    litter.rotation.y = -Math.PI / 2.4;
    litter.scale.setScalar(0.95);
    litter.userData.key = 'litter';
    s.add(litter);
    this.litters.push(litter);
    this.hoverables.push(litter);

    this.cat = this.part(a, 'cat');
    this.cat.position.set(3.3, 0, 3.6);
    this.cat.rotation.y = 0.6;
    this.cat.userData.body = this.cat.getObjectByName('cat_body');
    s.add(this.cat);
    return s;
  }

  private buildHall(a: Assets) {
    const s = new THREE.Scene();
    s.background = new THREE.Color(0x07060f);
    s.fog = new THREE.FogExp2(0x0a0718, 0.05);
    s.environment = this.env;
    s.add(new THREE.AmbientLight(0x6a5cff, 0.2));
    s.add(this.part(a, 'room_hall'));
    // 광택 바닥: 통로에 랙과 LED 가 비친다
    this.mirror = new Reflector(new THREE.PlaneGeometry(3.2, 42), {
      shader: FloorMirrorShader,
      color: 0xb8b0ff,
      textureWidth: 1024,
      textureHeight: 1024,
      clipBias: 0.003,
      multisample: 0,
    });
    const mm = this.mirror.material as THREE.ShaderMaterial;
    mm.transparent = true;
    mm.depthWrite = false;
    mm.uniforms.opacity.value = 0.32;
    this.mirror.rotation.x = -Math.PI / 2;
    this.mirror.position.set(0, 0.004, -17);
    s.add(this.mirror);
    this.addMotes(s, 'server', 420, new THREE.Vector3(-1.4, 0.2, -18), new THREE.Vector3(1.4, 3.8, 4), 0xa99cff, 0.035, 0.08);
    for (let i = 0; i < 14; i++) {
      [-1, 1].forEach((side) => {
        const r = this.makeRack(a);
        r.scale.set(1.3, 1.45, 1.3);
        r.position.set(side * 2.1, 0, -i * 1.35);
        r.rotation.y = side < 0 ? Math.PI / 2 : -Math.PI / 2;
        s.add(r);
        this.hallRacks.push(r);
      });
      if (i % 2 === 0) {
        const l = new THREE.PointLight(0x7d63ff, 1.3, 6, 2);
        l.position.set(0, 3.6, -i * 1.35);
        s.add(l);
      }
    }
    return s;
  }

  private dayScene(a: Assets, room: string, bg: number, sunPos: [number, number, number]) {
    const s = new THREE.Scene();
    s.background = new THREE.Color(bg);
    s.environment = this.env;
    s.add(new THREE.HemisphereLight(0xffffff, 0xb59b80, 0.45));
    const sun = new THREE.DirectionalLight(0xfff1dc, 1.4);
    sun.position.set(...sunPos);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.bias = -0.0004;
    sun.shadow.normalBias = 0.02;
    sun.shadow.radius = 4;
    Object.assign(sun.shadow.camera, { left: -5, right: 5, top: 5, bottom: -3 });
    s.add(sun);
    s.add(this.part(a, room));
    this.addRealtime(s, a.rooms, room);
    // 햇빛에 떠다니는 먼지
    this.addMotes(s, room === 'room_bath' ? 'litter' : 'hamster', 160, new THREE.Vector3(-3.5, 0.3, -1.8), new THREE.Vector3(4.5, 4.2, 3), 0xfff1d6, 0.03, 0.05);
    return s;
  }

  /** 실시간 조명을 받는 스캔 에셋(식물·책·쿠션): glb 에 rt_<방>_* 으로 실려 온다 */
  private addRealtime(s: THREE.Scene, root: THREE.Object3D, room: string) {
    root.children.filter((c) => c.name.startsWith(`rt_${room}_`)).forEach((c) => s.add(c.clone(true)));
  }

  /** 떠다니는 먼지 입자. 위치는 frame() 에서 천천히 흔든다 */
  private addMotes(s: THREE.Scene, view: View, n: number, min: THREE.Vector3, max: THREE.Vector3, color: number, size: number, speed: number) {
    const base = new Float32Array(n * 3);
    const phase = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      base[i * 3] = THREE.MathUtils.lerp(min.x, max.x, Math.random());
      base[i * 3 + 1] = THREE.MathUtils.lerp(min.y, max.y, Math.random());
      base[i * 3 + 2] = THREE.MathUtils.lerp(min.z, max.z, Math.random());
      phase[i] = Math.random() * Math.PI * 2;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(base.slice(), 3));
    const mat = new THREE.PointsMaterial({
      map: this.dot, color, size, transparent: true, opacity: 0.55, depthWrite: false, blending: THREE.AdditiveBlending, sizeAttenuation: true,
    });
    mat.color.multiplyScalar(1.6);
    const points = new THREE.Points(geo, mat);
    points.frustumCulled = false;
    s.add(points);
    this.motes.push({ points, base, phase, min, max, speed, view });
  }

  private driftMotes(t: number) {
    for (const m of this.motes) {
      if (m.view !== this.current) {
        continue;
      }
      const pos = m.points.geometry.getAttribute('position') as THREE.BufferAttribute;
      const arr = pos.array as Float32Array;
      const h = m.max.y - m.min.y;
      for (let i = 0; i < m.phase.length; i++) {
        const p = m.phase[i];
        arr[i * 3] = m.base[i * 3] + Math.sin(t * 0.3 + p) * 0.25;
        // 천천히 내려앉다가 위로 다시 나타난다
        const y = m.base[i * 3 + 1] - ((t * m.speed + p) % h);
        arr[i * 3 + 1] = y < m.min.y ? y + h : y;
        arr[i * 3 + 2] = m.base[i * 3 + 2] + Math.cos(t * 0.23 + p * 1.7) * 0.2;
      }
      pos.needsUpdate = true;
    }
  }

  private buildBath(a: Assets) {
    const s = this.dayScene(a, 'room_bath', 0xcfd8e3, [4, 6, 5]);
    const big = this.makeLitter(a);
    big.scale.setScalar(1.35);
    big.position.set(-0.4, 0, 0);
    s.add(big);
    this.litters.push(big);
    return s;
  }

  private buildDen(a: Assets) {
    const s = this.dayScene(a, 'room_den', 0xd8cdbd, [-3, 6, 4]);
    // 케이지 받침은 room_den 에 함께 구워져 있다
    const cage = this.makeCage(a, 1.25);
    cage.position.set(-0.3, 0, 0);
    s.add(cage);
    this.cages.push(cage);
    return s;
  }

  // ---- 데이터 반영 ---------------------------------------------------------

  setModel(m: HouseModel) {
    const prevNames = this.model?.nodes.map((n) => n.name).join(',');
    const changed = prevNames !== m.nodes.map((n) => n.name).join(',');
    this.model = m;
    if (!this.ready) {
      return;
    }
    if (changed || this.hallTags.length === 0) {
      this.rebuildTags(m.nodes);
    }
    const l = m.litter;
    const [text, color] = !l
      ? ['···', '#8d98a8']
      : !l.online
      ? ['OFF', '#8d98a8']
      : l.full
      ? ['FULL', '#ff6b6b']
      : l.fault > 0
      ? ['ERR', '#ff6b6b']
      : l.state === 3
      ? ['CLEAN', '#8fc7ff']
      : ['OK', '#4fd1a5'];
    for (const g of this.litters) {
      const screen = g.userData.screen as THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
      if (screen.userData.text !== text) {
        screen.material.map?.dispose();
        const t = textTex(text, color, '#0b0e12', 256, 96, 'bold 46px monospace');
        t.flipY = false; // glTF UV 는 위가 v=0
        screen.material.map = t;
        screen.material.needsUpdate = true;
        screen.userData.text = text;
      }
    }
  }

  /** 집 도면 바닥에 방 이름을 쓴다 (언어가 바뀌면 다시 그린다) */
  setLabels(t: Strings) {
    this.strings = t;
    if (!this.ready) {
      return;
    }
    const s = this.scenes.home;
    this.labels.forEach((m) => {
      s.remove(m);
      (m.material as THREE.MeshBasicMaterial).map?.dispose();
    });
    this.labels = [];
    const label = (text: string, x: number, z: number) => {
      const tex = canvasTex(512, 128, (g, w, h) => {
        g.font = 'bold 44px sans-serif';
        const tw = Math.min(w - 8, g.measureText(text).width + 56);
        g.fillStyle = 'rgba(12,15,20,0.62)';
        g.beginPath();
        g.roundRect((w - tw) / 2, 22, tw, h - 44, 42);
        g.fill();
        g.fillStyle = 'rgba(245,242,236,0.92)';
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.fillText(text, w / 2, h / 2 + 2);
      });
      const m = new THREE.Mesh(new THREE.PlaneGeometry(2.6, 0.65), new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false }));
      m.rotation.x = -Math.PI / 2;
      m.position.set(x, 0.05, z);
      s.add(m);
      this.labels.push(m);
    };
    label(t.roomServer, -6.7, -2.8);
    label(t.roomHamster, -1.2, -2.9);
    label(t.roomLitter, 7.0, 0.55);
    label(t.roomLiving, 0.5, 1.6);
  }

  private rebuildTags(nodes: NodeInfo[]) {
    const hall = this.scenes.server;
    this.hallTags.forEach((t) => {
      hall.remove(t);
      (t.material as THREE.MeshBasicMaterial).map?.dispose();
    });
    this.hallTags = [];
    nodes.slice(0, this.hallRacks.length).forEach((n, i) => {
      const r = this.hallRacks[i];
      const side = i % 2 === 0 ? -1 : 1;
      const color = n.health === 'bad' ? '#ff6b6b' : n.health === 'warn' ? '#f5b94a' : '#cfc6ff';
      const tag = new THREE.Mesh(
        new THREE.PlaneGeometry(1.5, 0.28),
        new THREE.MeshBasicMaterial({ map: textTex(n.name, color, 'rgba(10,8,24,0.85)'), transparent: true, toneMapped: false })
      );
      tag.position.set(side * 1.42, 3.25, r.position.z);
      tag.rotation.y = side < 0 ? Math.PI / 2 : -Math.PI / 2;
      hall.add(tag);
      this.hallTags.push(tag);
    });
  }

  private ledColor(i: number, health: string | undefined) {
    if (Math.random() < 0.3) {
      return LED_OFF;
    }
    if (health === 'bad' && i % 2 === 0) {
      return LED_BAD;
    }
    if (health === 'warn' && i % 3 === 0) {
      return LED_WARN;
    }
    return Math.random() < 0.8 ? LED_OK : LED_ALT;
  }

  private blink(racks: THREE.Object3D[], healthOf: (i: number) => string | undefined) {
    const c = new THREE.Color();
    racks.forEach((r, ri) => {
      const leds = r.userData.leds as THREE.InstancedMesh;
      const health = healthOf(ri);
      for (let k = 0; k < 3; k++) {
        const i = (Math.random() * 48) | 0;
        leds.setColorAt(i, c.set(this.ledColor(i, health)));
      }
      if (leds.instanceColor) {
        leds.instanceColor.needsUpdate = true;
      }
    });
  }

  // ---- 카메라 이동 ---------------------------------------------------------

  private tween(toPos: THREE.Vector3, toLook: THREE.Vector3, ms: number) {
    return new Promise<void>((res) => {
      const dur = this.reduced ? 1 : ms;
      const fromPos = this.camera.position.clone();
      const fromLook = this.camLook.clone();
      const start = performance.now();
      const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
      const step = (now: number) => {
        if (this.disposed) {
          return res();
        }
        const k = Math.min(1, (now - start) / dur);
        const e = ease(k);
        this.camera.position.lerpVectors(fromPos, toPos, e);
        this.camLook.lerpVectors(fromLook, toLook, e);
        this.camera.lookAt(this.camLook);
        if (k < 1) {
          requestAnimationFrame(step);
        } else {
          res();
        }
      };
      requestAnimationFrame(step);
    });
  }

  private wait(ms: number) {
    return new Promise((r) => setTimeout(r, this.reduced ? 0 : ms));
  }

  async enter(key: RoomKey) {
    if (!this.ready || this.busy || this.current === key) {
      return;
    }
    this.busy = true;
    this.setHovered(null);
    this.events.onViewChange(this.current, true);
    if (this.current !== 'home') {
      await this.toHome(true);
    }
    const a = this.approach[key];
    await this.tween(a.pos, a.look, 1300);
    this.fade.style.opacity = '1';
    await this.wait(350);
    const v = this.views[key];
    // 넓은 화면은 오른쪽 상세 패널만큼 시선을 오른쪽으로 옮겨 기기를 왼쪽에 세운다
    const look = v.look.clone();
    if (this.narrow && key !== 'server') {
      look.x -= 0.9;
    }
    // 복도(서버실)는 깊이로 보는 장면이라 거리 보정을 하지 않는다
    const scale = key === 'server' ? 1 : this.distScale;
    const away = (p: THREE.Vector3) => look.clone().add(p.clone().sub(look).multiplyScalar(scale));
    this.current = key;
    this.camera.position.copy(away(v.pos));
    this.camLook.copy(look);
    this.camera.lookAt(this.camLook);
    this.fade.style.opacity = '0';
    this.events.onViewChange(key, true);
    await this.tween(away(v.end!), look, 1400);
    this.busy = false;
    this.events.onViewChange(key, false);
  }

  async leave() {
    if (this.busy || this.current === 'home') {
      return;
    }
    this.busy = true;
    await this.toHome(false);
    this.busy = false;
    this.events.onViewChange('home', false);
  }

  private async toHome(silent: boolean) {
    this.events.onViewChange('home', true);
    this.fade.style.opacity = '1';
    await this.wait(350);
    this.current = 'home';
    this.camera.position.set(1.5, 6, 3);
    this.camLook.copy(this.views.home.look);
    this.camera.lookAt(this.camLook);
    this.fade.style.opacity = '0';
    if (!silent) {
      await this.tween(this.views.home.pos, this.views.home.look, 1100);
    }
  }

  focusNode(i: number) {
    const r = this.hallRacks[i];
    if (!r || this.current !== 'server') {
      return;
    }
    const z = r.position.z;
    const side = Math.sign(r.position.x);
    this.tween(new THREE.Vector3(-side * 0.5, 1.7, z + 2.2), new THREE.Vector3(side * 2, 1.6, z - 0.4), 900);
  }

  /** 툴팁 위치 (컨테이너 기준 px) */
  anchorOf(key: RoomKey): { x: number; y: number } | null {
    if (this.current !== 'home') {
      return null;
    }
    const pts: Record<RoomKey, THREE.Vector3> = {
      server: new THREE.Vector3(-7.2, 2.4, -5.2),
      hamster: new THREE.Vector3(-1.2, 2.4, -4.6),
      litter: new THREE.Vector3(7.4, 2.6, -1.4),
    };
    const p = pts[key].clone().project(this.camera);
    const w = this.renderer.domElement.clientWidth;
    const h = this.renderer.domElement.clientHeight;
    return { x: ((p.x + 1) / 2) * w, y: ((1 - p.y) / 2) * h };
  }

  // ---- 입력 ---------------------------------------------------------------

  private pick(ev: PointerEvent | MouseEvent, list: THREE.Object3D[]) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.ndc.set(((ev.clientX - rect.left) / rect.width) * 2 - 1, -((ev.clientY - rect.top) / rect.height) * 2 + 1);
    this.ray.setFromCamera(this.ndc, this.camera);
    const hit = this.ray.intersectObjects(list, true)[0];
    if (!hit) {
      return null;
    }
    let o: THREE.Object3D | null = hit.object;
    while (o && !list.includes(o)) {
      o = o.parent;
    }
    return o;
  }

  private setHovered(o: THREE.Object3D | null) {
    if (o === this.hovered) {
      return;
    }
    this.hovered = o;
    this.renderer.domElement.style.cursor = o ? 'pointer' : '';
    this.events.onHover(o ? (o.userData.key as RoomKey) : null);
  }

  private onPointerMove = (ev: PointerEvent) => {
    if (this.busy || !this.ready) {
      return;
    }
    if (this.current === 'home') {
      this.setHovered(this.pick(ev, this.hoverables));
    } else if (this.current === 'server') {
      const n = this.model?.nodes.length ?? 0;
      this.renderer.domElement.style.cursor = this.pick(ev, this.hallRacks.slice(0, n)) ? 'pointer' : '';
    }
  };

  private onPointerLeave = () => {
    if (this.current === 'home') {
      this.setHovered(null);
    }
  };

  private onClick = (ev: MouseEvent) => {
    if (this.busy || !this.ready) {
      return;
    }
    if (this.current === 'home') {
      const g = this.pick(ev, this.hoverables);
      if (g) {
        this.enter(g.userData.key as RoomKey);
      }
    } else if (this.current === 'server') {
      const n = this.model?.nodes.length ?? 0;
      const racks = this.hallRacks.slice(0, n);
      const r = this.pick(ev, racks);
      if (r) {
        const i = racks.indexOf(r);
        this.events.onNodeClick(i);
        this.focusNode(i);
      }
    }
  };

  // ---- 루프 / 크기 ---------------------------------------------------------

  resize(w: number, h: number) {
    this.renderer.setSize(w, h, false);
    this.renderer.domElement.style.width = `${w}px`;
    this.renderer.domElement.style.height = `${h}px`;
    this.composer.setPixelRatio(this.renderer.getPixelRatio());
    this.composer.setSize(w, h);
    this.camera.aspect = w / Math.max(1, h);
    this.narrow = w < 640;
    this.distScale = Math.max(1, Math.min(1.9, 1.6 / Math.max(0.3, this.camera.aspect)));
    this.camera.fov = this.narrow ? 58 : 40;
    this.camera.updateProjectionMatrix();
  }

  private frame = (now: number) => {
    if (this.disposed) {
      return;
    }
    const t = (now - this.t0) / 1000;
    const m = this.model;
    if (!this.reduced) {
      // 쳇바퀴: 실데이터 rpm (센서 연결 전에는 천천히 돈다)
      const rpm = m?.hamster.connected ? m.hamster.rpm ?? 0 : 12;
      const w = (rpm / 60) * Math.PI * 2;
      for (const c of this.cages) {
        (c.userData.wheel as THREE.Object3D).rotation.z -= w / 60;
        (c.userData.ham as THREE.Object3D).position.y = c.userData.hamY + (rpm > 0 ? Math.abs(Math.sin(t * 14)) * 0.015 : 0);
      }
      // 화장실: 청소 중(state = 3)이면 드럼이 돈다
      const cleaning = m?.litter?.state === 3;
      for (const g of this.litters) {
        const drum = g.userData.drum as THREE.Object3D;
        drum.rotation.z = cleaning ? Math.sin(t * 0.6) * Math.PI * 0.9 : drum.rotation.z * 0.95;
      }
      const body = this.cat?.userData.body as THREE.Object3D | undefined;
      if (body) {
        body.scale.y = 1 + Math.sin(t * 1.6) * 0.025;
      }
      const nodes = m?.nodes ?? [];
      const worst = nodes.some((n) => n.health === 'bad') ? 'bad' : nodes.some((n) => n.health === 'warn') ? 'warn' : 'ok';
      if (this.current === 'home') {
        this.blink(this.houseRacks, () => worst);
      }
      if (this.current === 'server') {
        this.blink(this.hallRacks.slice(0, 16), (i) => nodes[i]?.health);
      }
      if (this.current === 'home' && !this.busy) {
        this.camera.position.x = this.views.home.pos.x + Math.sin(t * 0.25) * 0.4;
        this.camera.lookAt(this.camLook);
      }
      this.driftMotes(t);
      this.finalPass.uniforms.time.value = t % 100;
    }
    if (this.bloomView !== this.current) {
      const b = LOOK[this.current];
      this.finalPass.uniforms.exposure.value = b.exposure;
      this.bloom.strength = b.strength;
      this.bloom.radius = b.radius;
      this.bloom.threshold = b.threshold;
      this.bloomView = this.current;
    }
    this.renderPass.scene = this.scenes[this.current];
    this.composer.render();
    this.raf = requestAnimationFrame(this.frame);
  };

  dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    const el = this.renderer.domElement;
    el.removeEventListener('pointermove', this.onPointerMove);
    el.removeEventListener('pointerleave', this.onPointerLeave);
    el.removeEventListener('click', this.onClick);
    const seen = new Set<unknown>();
    Object.values(this.scenes).forEach((s) =>
      s.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (mesh.geometry && !seen.has(mesh.geometry)) {
          seen.add(mesh.geometry);
          mesh.geometry.dispose();
        }
        const mats = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
        mats.forEach((mm) => {
          if (seen.has(mm)) {
            return;
          }
          seen.add(mm);
          const std = mm as THREE.MeshStandardMaterial;
          std.map?.dispose();
          mm.dispose();
        });
      })
    );
    this.env.dispose();
    this.dot.dispose();
    this.mirror?.dispose();
    this.bloom.dispose();
    this.composer.renderTarget1.dispose();
    this.composer.renderTarget2.dispose();
    this.renderer.dispose();
    el.remove();
    this.fade.remove();
  }
}
