import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { GammaCorrectionShader } from 'three/examples/jsm/shaders/GammaCorrectionShader.js';
import { CopyShader } from 'three/examples/jsm/shaders/CopyShader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

import {
  latLonToVec3,
  greatCircleArcPoints,
  getUtcSunDirection,
  clamp,
} from '../core/geo.js';
import { REGIONS, BACKBONE_LINKS, REGION_BY_ID } from '../core/regions.js';

const ASSET_BASE_URL =
  'https://api.getlayers.ai/storage/v1/object/public/public/assets/ascend-d9857ad1f2';
const PLANET_GLB = `${ASSET_BASE_URL}/planet.glb`;
const PLANET_LIGHTS_GLB = `${ASSET_BASE_URL}/planet-lights.glb`;
const PLANET_CLOUDS_PNG = `${ASSET_BASE_URL}/planet-clouds.png`;

const CONFIG = {
  rimColor: '#c1faff',
  rimPower: 2.4,
  nightLights: 11.5,
  terrainDepth: 0.34,
  terrainShade: 1.32,
  oceanGlint: 0.45,
  oceanDeep: 0.14,
  oceanFlow: 2.8,
  oceanFlowSpeed: 0.75,
  oceanFlowScale: 2.1,
  glowColor: '#3a6cff',
  glowIntensity: 3.15,
  planetRadius: 1.95,
  spin: 0.018,
  initRotation: 0.15,
  tilt: 0.24,
  cloud1Height: 1.005,
  cloud1Opacity: 0.52,
  cloud1Spin: 0.03,
  cloud2Height: 1.028,
  cloud2Opacity: 0.42,
  cloud2Spin: 0.065,
  cloud3Height: 1.068,
  cloud3Opacity: 0.36,
  cloud3Spin: 0.05,
  bgColor: '#040a1e',
  flameColor: '#3a6cff',
  flameColor2: '#5df0a8',
  flameAmt: 0.11,
  atmoColor: '#9fc4ff',
  atmoCount: 280,
  atmoSize: 20,
  atmoSpeed: 0.65,
  starColor: '#cfe0ff',
  starCount: 1500,
  starSize: 1.55,
  starFlicker: 1.0,
};

const LAYERS = { NONE: 0, TORUS_SCENE: 1, BLOOM_SCENE: 2, ENTIRE_SCENE: 3 };

const STATUS_COLORS = {
  healthy: new THREE.Color('#5df0a8'),
  degraded: new THREE.Color('#ffd27a'),
  critical: new THREE.Color('#ff5c7a'),
};

const STATUS_ARC_COLORS = {
  healthy: new THREE.Color('#3b82f6'),
  degraded: new THREE.Color('#ffd27a'),
  critical: new THREE.Color('#ff5c7a'),
};

const hexToVec3 = (hex) => {
  const c = new THREE.Color(hex);
  return new THREE.Vector3(c.r, c.g, c.b);
};

const SNOISE = `
  vec4 permute(vec4 x){return mod(((x*34.0)+1.0)*x, 289.0);}
  vec4 taylorInvSqrt(vec4 r){return 1.79284291400159 - 0.85373472095314 * r;}
  float snoise(vec3 v){
    const vec2 C = vec2(1.0/6.0, 1.0/3.0); const vec4 D = vec4(0.0, 0.5, 1.0, 2.0);
    vec3 i = floor(v + dot(v, C.yyy)); vec3 x0 = v - i + dot(i, C.xxx);
    vec3 g = step(x0.yzx, x0.xyz); vec3 l = 1.0 - g;
    vec3 i1 = min(g.xyz, l.zxy); vec3 i2 = max(g.xyz, l.zxy);
    vec3 x1 = x0 - i1 + 1.0 * C.xxx; vec3 x2 = x0 - i2 + 2.0 * C.xxx; vec3 x3 = x0 - 1.0 + 3.0 * C.xxx;
    i = mod(i, 289.0);
    vec4 p = permute(permute(permute(i.z + vec4(0.0, i1.z, i2.z, 1.0)) + i.y + vec4(0.0, i1.y, i2.y, 1.0)) + i.x + vec4(0.0, i1.x, i2.x, 1.0));
    float n_ = 1.0/7.0; vec3 ns = n_ * D.wyz - D.xzx;
    vec4 j = p - 49.0 * floor(p * ns.z *ns.z);
    vec4 x_ = floor(j * ns.z); vec4 y_ = floor(j - 7.0 * x_);
    vec4 x = x_ *ns.x + ns.yyyy; vec4 y = y_ *ns.x + ns.yyyy; vec4 h = 1.0 - abs(x) - abs(y);
    vec4 b0 = vec4(x.xy, y.xy); vec4 b1 = vec4(x.zw, y.zw);
    vec4 s0 = floor(b0)*2.0 + 1.0; vec4 s1 = floor(b1)*2.0 + 1.0; vec4 sh = -step(h, vec4(0.0));
    vec4 a0 = b0.xzyw + s0.xzyw*sh.xxyy; vec4 a1 = b1.xzyw + s1.xzyw*sh.zzww;
    vec3 p0 = vec3(a0.xy,h.x); vec3 p1 = vec3(a0.zw,h.y); vec3 p2 = vec3(a1.xy,h.z); vec3 p3 = vec3(a1.zw,h.w);
    vec4 norm = taylorInvSqrt(vec4(dot(p0,p0), dot(p1,p1), dot(p2, p2), dot(p3,p3)));
    p0 *= norm.x; p1 *= norm.y; p2 *= norm.z; p3 *= norm.w;
    vec4 m = max(0.5 - vec4(dot(x0,x0), dot(x1,x1), dot(x2,x2), dot(x3,x3)), 0.0); m = m * m;
    return 42.0 * dot(m*m, vec4(dot(p0,x0), dot(p1,x1), dot(p2,x2), dot(p3,x3)));
  }
`;

export function createOrbitGlobe(canvas, callbacks = {}) {
  const {
    onSelectRegion = () => {},
    onHoverRegion = () => {},
    onPerfUpdate = () => {},
    onReady = () => {},
    onError = () => {},
  } = callbacks;

  const prefersReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  let width = window.innerWidth;
  let height = window.innerHeight;
  let dprCap = Math.min(window.devicePixelRatio || 1, 2);
  let activeDpr = dprCap;
  let adaptiveDpr = true;

  let renderer;
  try {
    renderer = new THREE.WebGL1Renderer({ canvas, antialias: true, powerPreference: 'high-performance' });
  } catch (err) {
    onError(err);
    return null;
  }

  renderer.setPixelRatio(activeDpr);
  renderer.setSize(width, height, false);
  renderer.outputEncoding = THREE.sRGBEncoding;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.VSMShadowMap;
  renderer.setClearColor(0x000000, 1);
  renderer.info.autoReset = false;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x000000);

  const camera = new THREE.PerspectiveCamera(42, width / height, 0.1, 220);
  // Start facing Europe / Africa / Atlantic so continents, hubs, and terminator shine immediately
  camera.layers.enable(LAYERS.TORUS_SCENE);
  camera.layers.enable(LAYERS.BLOOM_SCENE);
  camera.layers.enable(LAYERS.ENTIRE_SCENE);
  scene.add(camera);

  const ambientLight = new THREE.AmbientLight(0xffffff, 1.75);
  ambientLight.layers.set(LAYERS.ENTIRE_SCENE);
  scene.add(ambientLight);

  const dirLight = new THREE.DirectionalLight(0xffffff, 0.8);
  dirLight.position.set(0, 10, 2);
  dirLight.layers.set(LAYERS.ENTIRE_SCENE);
  scene.add(dirLight);

  const blackTex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
  blackTex.needsUpdate = true;

  // Postprocessing pipeline
  const torusComposer = new EffectComposer(renderer);
  torusComposer.renderToScreen = false;
  torusComposer.setPixelRatio(activeDpr);
  torusComposer.setSize(width, height);
  torusComposer.addPass(new RenderPass(scene, camera));
  torusComposer.addPass(new ShaderPass(GammaCorrectionShader));
  torusComposer.addPass(new UnrealBloomPass(new THREE.Vector2(width, height), 0.22, 0.2, 0));
  torusComposer.addPass(new ShaderPass(CopyShader));

  const bloomComposer = new EffectComposer(renderer);
  bloomComposer.renderToScreen = false;
  bloomComposer.setPixelRatio(activeDpr);
  bloomComposer.setSize(width, height);
  bloomComposer.addPass(new RenderPass(scene, camera));
  bloomComposer.addPass(new UnrealBloomPass(new THREE.Vector2(width, height), 0.5, 0.6, 0));
  bloomComposer.addPass(new ShaderPass(GammaCorrectionShader));

  const FinalPass = {
    uniforms: {
      iTime: { value: 0 },
      tDiffuse: { value: null },
      torusTexture: { value: null },
      bloomTexture: { value: null },
      haloTexture: { value: null },
      uBg: { value: hexToVec3(CONFIG.bgColor) },
      uFlameA: { value: hexToVec3(CONFIG.flameColor) },
      uFlameB: { value: hexToVec3(CONFIG.flameColor2) },
      uFlameAmt: { value: CONFIG.flameAmt },
    },
    vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position, 1.0); }`,
    fragmentShader: `
      uniform float iTime; uniform sampler2D tDiffuse; uniform sampler2D bloomTexture;
      uniform sampler2D torusTexture; uniform sampler2D haloTexture;
      uniform vec3 uBg; uniform vec3 uFlameA; uniform vec3 uFlameB; uniform float uFlameAmt;
      varying vec2 vUv;
      vec3 warp3d(vec3 pos, float t){ float curv=.8,a=1.9,b=0.7; pos*=2.;
        pos.x+=curv*sin(t+a*pos.y)+t*b; pos.y+=curv*cos(t+a*pos.x);
        pos.y+=curv*sin(t+a*pos.z)+t*b; pos.z+=curv*cos(t+a*pos.y);
        pos.z+=curv*sin(t+a*pos.x)+t*b; pos.x+=curv*cos(t+a*pos.z);
        return 0.5+0.5*cos(pos.xyz+vec3(1,2,4)); }
      void main(){
        vec2 uv = 2.*vUv - 1.;
        vec3 w = pow(warp3d(vec3(uv.x, sin(uv.y), uv.y), iTime*0.8), vec3(1.5));
        vec3 flame = 1.5*uFlameA*w.x; flame*=w.y; flame += uFlameB*w.z;
        flame *= smoothstep(0.25, 1., abs(uv.y));
        float md = smoothstep(-0.7, 1., -uv.y*uv.x); flame *= md*md;
        vec3 bg = uBg * (1.0 - 0.42 * length(uv));
        vec3 halo = texture2D(haloTexture, vUv).xyz;
        gl_FragColor = vec4(bg + flame*uFlameAmt + texture2D(bloomTexture, vUv).xyz + texture2D(torusTexture, vUv).xyz + texture2D(tDiffuse, vUv).xyz + halo, 1.);
      }`,
  };

  const finalComposer = new EffectComposer(renderer);
  finalComposer.setPixelRatio(activeDpr);
  finalComposer.setSize(width, height);
  finalComposer.addPass(new RenderPass(scene, camera));
  const finalPass = new ShaderPass(FinalPass);
  finalPass.uniforms.torusTexture.value = torusComposer.renderTarget1.texture;
  finalPass.uniforms.bloomTexture.value = bloomComposer.renderTarget1.texture;
  finalPass.uniforms.haloTexture.value = blackTex;
  finalComposer.addPass(finalPass);

  // Interactive OrbitControls
  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.06;
  controls.enablePan = false;
  controls.enableRotate = true;
  controls.enableZoom = true;
  controls.minDistance = 3.1;
  controls.maxDistance = 12.5;
  controls.rotateSpeed = 0.55;
  controls.zoomSpeed = 0.75;
  controls.target.set(0, 0, 0);

  // Interactive state
  let autoRotate = !prefersReduced;
  let liveTerminator = true;
  let showArcs = true;
  let selectedRegionId = null;
  let hoveredRegionId = null;
  let isUserDragging = false;
  let flyState = null;

  controls.addEventListener('start', () => {
    isUserDragging = true;
    flyState = null;
  });
  controls.addEventListener('end', () => {
    isUserDragging = false;
  });

  // Shared uniforms
  const uRes = new THREE.Vector2(width * activeDpr, height * activeDpr);
  const studioSunDir = new THREE.Vector3(-0.9, 0.18, 0.4).normalize();
  const activeSunDir = studioSunDir.clone();

  // Hierarchy
  const worldGroup = new THREE.Group();
  scene.add(worldGroup);

  const planetGroup = new THREE.Group();
  planetGroup.rotation.z = CONFIG.tilt;
  planetGroup.rotation.y = CONFIG.initRotation;
  worldGroup.add(planetGroup);

  // Align default camera direction to Atlantic/Europe/Africa (~26N, 8E)
  const homeDirLocal = latLonToVec3(26, 8, 1);
  const homeVec = new THREE.Vector3(homeDirLocal.x, homeDirLocal.y, homeDirLocal.z)
    .applyEuler(new THREE.Euler(0, CONFIG.initRotation, CONFIG.tilt, 'XYZ'))
    .normalize();
  camera.position.copy(homeVec.clone().multiplyScalar(6.5));

  const cloudGroup = new THREE.Group();
  cloudGroup.rotation.z = CONFIG.tilt;
  cloudGroup.visible = false;
  worldGroup.add(cloudGroup);

  const markerGroup = new THREE.Group();
  planetGroup.add(markerGroup);

  const arcGroup = new THREE.Group();
  planetGroup.add(arcGroup);

  // Atmosphere halo glow billboard
  const glowMat = new THREE.ShaderMaterial({
    uniforms: {
      uGlow: { value: hexToVec3(CONFIG.glowColor) },
      uIntensity: { value: CONFIG.glowIntensity },
    },
    vertexShader: `varying vec2 vUv; void main(){ vUv=uv; gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.0); }`,
    fragmentShader: `
      uniform vec3 uGlow; uniform float uIntensity; varying vec2 vUv;
      void main(){
        float d = length(vUv - 0.5) * 2.0;
        float a = pow(clamp(1.0 - d, 0.0, 1.0), 2.25);
        gl_FragColor = vec4(uGlow * a * uIntensity, a);
      }
    `,
    transparent: true,
    side: THREE.DoubleSide,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const glowMesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), glowMat);
  glowMesh.scale.setScalar(CONFIG.planetRadius * 2.25);
  glowMesh.layers.set(LAYERS.ENTIRE_SCENE);
  worldGroup.add(glowMesh);

  // Ambient motes
  const atmoGeo = new THREE.BufferGeometry();
  const atmoPos = new Float32Array(CONFIG.atmoCount * 3);
  const atmoSizes = new Float32Array(CONFIG.atmoCount);
  const atmoSeeds = new Float32Array(CONFIG.atmoCount);
  for (let i = 0; i < CONFIG.atmoCount; i++) {
    atmoPos[i * 3] = Math.random() * 2 - 1;
    atmoPos[i * 3 + 1] = Math.random() * 2 - 1;
    atmoPos[i * 3 + 2] = Math.random() * 2 - 1;
    atmoSizes[i] = CONFIG.atmoSize * (0.4 + Math.random());
    atmoSeeds[i] = Math.random() * 100;
  }
  atmoGeo.setAttribute('position', new THREE.BufferAttribute(atmoPos, 3));
  atmoGeo.setAttribute('size', new THREE.BufferAttribute(atmoSizes, 1));
  atmoGeo.setAttribute('seed', new THREE.BufferAttribute(atmoSeeds, 1));

  const atmoMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uRes: { value: uRes },
      uColor: { value: hexToVec3(CONFIG.atmoColor) },
    },
    vertexShader: `
      attribute float size; attribute float seed; uniform float uTime; uniform vec2 uRes;
      varying float vA;
      vec3 warp(vec3 p, float t){ float c=0.9,a=1.9,b=0.02,s=0.05; p*=2.;
        p.x+=c*sin(s*t+a*p.y)+t*b; p.y+=c*cos(s*t+a*p.x); p.y+=c*sin(s*t+a*p.z)+t*b;
        p.z+=c*cos(s*t+a*p.y); p.z+=c*sin(s*t+a*p.x)+t*b; p.x+=c*cos(s*t+a*p.z);
        return cos(p+vec3(1,2,4)); }
      void main(){
        vec3 v = position*4.2 + warp(position, uTime)*1.1;
        vec4 mv = modelViewMatrix * vec4(v, 1.0);
        float r = length(v); float farF = 1.0 - smoothstep(5.0, 6.5, r); float nearF = smoothstep(0.0, 0.5, -mv.z);
        vA = farF * nearF;
        gl_PointSize = max(size * uRes.y / 900.0 / -mv.z, 1.0);
        gl_Position = projectionMatrix * mv;
      }
    `,
    fragmentShader: `
      uniform vec3 uColor; varying float vA;
      void main(){ vec2 p = gl_PointCoord - 0.5; float l = length(p); if (l > 0.5) discard;
        float tex = smoothstep(0.5, 0.0, l); gl_FragColor = vec4(uColor * tex, tex * vA * 0.48); }
    `,
    transparent: true,
    depthWrite: false,
    depthTest: false,
    blending: THREE.AdditiveBlending,
  });
  const atmoPoints = new THREE.Points(atmoGeo, atmoMat);
  atmoPoints.frustumCulled = false;
  atmoPoints.layers.set(LAYERS.ENTIRE_SCENE);
  atmoPoints.onBeforeRender = () => {
    const perfNow = performance.now() * 0.001;
    atmoMat.uniforms.uTime.value = perfNow * CONFIG.atmoSpeed * 8;
    atmoPoints.position.copy(camera.position);
    finalPass.uniforms.iTime.value = perfNow;
  };
  scene.add(atmoPoints);

  // Starfield
  const starGeo = new THREE.BufferGeometry();
  const starPos = new Float32Array(CONFIG.starCount * 3);
  const starSeeds = new Float32Array(CONFIG.starCount);
  const starBright = new Float32Array(CONFIG.starCount);
  for (let i = 0; i < CONFIG.starCount; i++) {
    const u = Math.random();
    const v = Math.random();
    const theta = 2 * Math.PI * u;
    const phi = Math.acos(2 * v - 1);
    const r = 96;
    starPos[i * 3] = r * Math.sin(phi) * Math.cos(theta);
    starPos[i * 3 + 1] = r * Math.sin(phi) * Math.sin(theta);
    starPos[i * 3 + 2] = r * Math.cos(phi);
    starSeeds[i] = Math.random() * Math.PI * 20;
    starBright[i] = 0.35 + Math.random() * 0.65;
  }
  starGeo.setAttribute('position', new THREE.BufferAttribute(starPos, 3));
  starGeo.setAttribute('seed', new THREE.BufferAttribute(starSeeds, 1));
  starGeo.setAttribute('bright', new THREE.BufferAttribute(starBright, 1));

  const starMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uSize: { value: CONFIG.starSize },
      uFlicker: { value: CONFIG.starFlicker },
      uColor: { value: hexToVec3(CONFIG.starColor) },
      uRes: { value: uRes },
    },
    vertexShader: `
      attribute float seed; attribute float bright;
      uniform float uTime; uniform float uSize; uniform float uFlicker; uniform vec2 uRes;
      varying float vTw;
      void main(){
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        float tw = 0.6 + 0.4 * sin(uTime * uFlicker + seed);
        vTw = bright * tw;
        gl_PointSize = max(uSize * uRes.y / 900.0 * (96.0 / max(-mv.z, 1.0)), 1.0);
        gl_Position = projectionMatrix * mv;
      }
    `,
    fragmentShader: `
      uniform vec3 uColor; varying float vTw;
      void main(){
        vec2 p = gl_PointCoord - 0.5; float l = length(p); if (l > 0.5) discard;
        float core = smoothstep(0.5, 0.0, l);
        gl_FragColor = vec4(uColor, core * vTw);
      }
    `,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: THREE.AdditiveBlending,
  });
  const starPoints = new THREE.Points(starGeo, starMat);
  starPoints.frustumCulled = false;
  starPoints.layers.set(LAYERS.ENTIRE_SCENE);
  scene.add(starPoints);

  // Interactive calibrated region beacons (core + animated ping ring + hit sphere)
  const regionObjects = {};
  const hitMeshes = [];

  const ringGeo = new THREE.PlaneGeometry(0.28, 0.28);
  const coreGeo = new THREE.SphereGeometry(0.028, 12, 12);
  const hitGeo = new THREE.SphereGeometry(0.11, 10, 10);
  const hitMat = new THREE.MeshBasicMaterial({ visible: false });

  REGIONS.forEach((def, idx) => {
    const pos = latLonToVec3(def.lat, def.lon, CONFIG.planetRadius * 1.016);
    const normal = new THREE.Vector3(pos.x, pos.y, pos.z).normalize();

    const anchor = new THREE.Group();
    anchor.position.set(pos.x, pos.y, pos.z);
    anchor.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), normal);

    const ringMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uColor: { value: STATUS_COLORS.healthy.clone() },
        uPhase: { value: idx / REGIONS.length },
        uSpeed: { value: 0.45 },
        uBoost: { value: 0.0 },
      },
      vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: `
        uniform float uTime; uniform vec3 uColor; uniform float uPhase; uniform float uSpeed; uniform float uBoost;
        varying vec2 vUv;
        void main(){
          float d = length(vUv - 0.5) * 2.0;
          if (d > 1.0) discard;
          float ph = fract(uTime * uSpeed + uPhase);
          float ring1 = smoothstep(0.09, 0.0, abs(d - ph)) * (1.0 - ph);
          float ph2 = fract(uTime * uSpeed + uPhase + 0.5);
          float ring2 = smoothstep(0.07, 0.0, abs(d - ph2)) * (1.0 - ph2) * (0.45 + uBoost * 0.55);
          float halo = smoothstep(0.45, 0.0, d) * (0.55 + uBoost * 0.45);
          float alpha = clamp(ring1 + ring2 + halo, 0.0, 1.0);
          gl_FragColor = vec4(uColor * (1.1 + uBoost * 0.35), alpha);
        }
      `,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    const ringMesh = new THREE.Mesh(ringGeo, ringMat);
    ringMesh.position.z = 0.008;
    ringMesh.renderOrder = 4;
    ringMesh.layers.set(LAYERS.ENTIRE_SCENE);
    anchor.add(ringMesh);

    const coreMat = new THREE.MeshBasicMaterial({
      color: STATUS_COLORS.healthy.clone(),
      depthWrite: false,
    });
    const coreMesh = new THREE.Mesh(coreGeo, coreMat);
    coreMesh.position.z = 0.012;
    coreMesh.renderOrder = 5;
    coreMesh.layers.set(LAYERS.ENTIRE_SCENE);
    anchor.add(coreMesh);

    const hitMesh = new THREE.Mesh(hitGeo, hitMat);
    hitMesh.userData.regionId = def.id;
    hitMesh.layers.set(LAYERS.ENTIRE_SCENE);
    anchor.add(hitMesh);
    hitMeshes.push(hitMesh);

    markerGroup.add(anchor);
    regionObjects[def.id] = {
      def,
      anchor,
      ringMesh,
      ringMat,
      coreMesh,
      coreMat,
      hitMesh,
      localNormal: normal.clone(),
      status: 'healthy',
    };
  });

  // Animated great-circle backbone arcs
  const arcEntries = [];
  BACKBONE_LINKS.forEach(([fromId, toId], idx) => {
    const fromDef = REGION_BY_ID[fromId];
    const toDef = REGION_BY_ID[toId];
    if (!fromDef || !toDef) return;

    const pts = greatCircleArcPoints(fromDef, toDef, CONFIG.planetRadius, 52, 0.24);
    const positions = new Float32Array(pts.length * 3);
    const progress = new Float32Array(pts.length);
    for (let i = 0; i < pts.length; i++) {
      positions[i * 3] = pts[i].x;
      positions[i * 3 + 1] = pts[i].y;
      positions[i * 3 + 2] = pts[i].z;
      progress[i] = i / (pts.length - 1);
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('aT', new THREE.BufferAttribute(progress, 1));

    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uColor: { value: STATUS_ARC_COLORS.healthy.clone() },
        uOpacity: { value: 0.32 },
        uSpeed: { value: 0.32 + (idx % 3) * 0.08 },
        uOffset: { value: idx * 0.27 },
      },
      vertexShader: `
        attribute float aT;
        varying float vT;
        void main(){
          vT = aT;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform float uTime; uniform vec3 uColor; uniform float uOpacity;
        uniform float uSpeed; uniform float uOffset;
        varying float vT;
        void main(){
          float pulse = fract(vT - uTime * uSpeed + uOffset);
          float packet = smoothstep(0.24, 0.0, pulse) * 0.95;
          float revPulse = fract((1.0 - vT) - uTime * (uSpeed * 0.75) + uOffset * 1.3);
          float revPacket = smoothstep(0.16, 0.0, revPulse) * 0.45;
          float endFade = smoothstep(0.0, 0.08, vT) * smoothstep(1.0, 0.92, vT);
          float alpha = (uOpacity + packet * 0.85 + revPacket * 0.4) * endFade;
          vec3 col = mix(uColor, vec3(1.0), packet * 0.35);
          gl_FragColor = vec4(col, clamp(alpha, 0.0, 1.0));
        }
      `,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });

    const line = new THREE.Line(geo, mat);
    line.renderOrder = 3;
    line.layers.set(LAYERS.ENTIRE_SCENE);
    arcGroup.add(line);
    arcEntries.push({
      id: `${fromId}__${toId}`,
      from: fromId,
      to: toId,
      line,
      mat,
      baseSpeed: 0.32 + (idx % 3) * 0.08,
      status: 'healthy',
    });
  });

  // Cloud shells
  const cloudEntries = [];
  const cloudTimeUniforms = [];
  const cloudSunUniforms = [];
  const texLoader = new THREE.TextureLoader();
  texLoader.setCrossOrigin('anonymous');
  texLoader.load(PLANET_CLOUDS_PNG, (cloudTex) => {
    cloudTex.wrapS = THREE.RepeatWrapping;
    cloudTex.wrapT = THREE.RepeatWrapping;
    cloudTex.repeat.set(5, 5);

    const layers = [
      { hKey: 'cloud1Height', oKey: 'cloud1Opacity', sKey: 'cloud1Spin', ry: 0.0, phase: 0.0 },
      { hKey: 'cloud2Height', oKey: 'cloud2Opacity', sKey: 'cloud2Spin', ry: 2.2, phase: 13.0 },
      { hKey: 'cloud3Height', oKey: 'cloud3Opacity', sKey: 'cloud3Spin', ry: 4.3, phase: 27.0 },
    ];
    layers.forEach((layer) => {
      const geo = new THREE.SphereGeometry(CONFIG.planetRadius * CONFIG[layer.hKey], 64, 64);
      const mat = new THREE.MeshStandardMaterial({
        map: cloudTex,
        transparent: true,
        depthWrite: false,
      });
      mat.customProgramCacheKey = () => 'orbitops-cloud-v1';
      mat.onBeforeCompile = (shader) => {
        shader.uniforms.uTime = { value: 0 };
        shader.uniforms.uSunDir = { value: activeSunDir };
        shader.uniforms.noiseScale = { value: 20 };
        shader.uniforms.uSpeedX = { value: 1 };
        shader.uniforms.uSpeedY = { value: 2 };
        shader.uniforms.uSpeedZ = { value: 2 };
        shader.uniforms.uOpacity = { value: CONFIG[layer.oKey] };
        shader.uniforms.uPhase = { value: layer.phase };
        cloudTimeUniforms.push(shader.uniforms.uTime);
        cloudSunUniforms.push(shader.uniforms.uSunDir);

        shader.vertexShader =
          'varying vec2 vCloudUv;\n' +
          shader.vertexShader.replace(/void\s+main\s*\(\s*\)\s*\{/, 'void main() {\n  vCloudUv = uv;');

        shader.fragmentShader =
          `varying vec2 vCloudUv;
          uniform float uTime; uniform vec3 uSunDir; uniform float noiseScale;
          uniform float uSpeedX; uniform float uSpeedY; uniform float uSpeedZ;
          uniform float uOpacity; uniform float uPhase;
          ${SNOISE}\n` +
          shader.fragmentShader.replace(
            '#include <dithering_fragment>',
            `#include <dithering_fragment>
            gl_FragColor.rgb = vec3(1.0);
            float cloudNoise = snoise(vec3(vCloudUv.x * noiseScale + uTime * uSpeedX + uPhase, vCloudUv.y * noiseScale - uTime * uSpeedY + uPhase, uTime * uSpeedZ + uPhase));
            float cloudNdv = max(dot(normalize(vNormal), normalize(vViewPosition)), 0.0);
            float cloudEdge = pow(1.0 - cloudNdv, 3.0);
            float cloudMod = mix(cloudNoise, 1.0, cloudEdge);
            float cloudNdl = dot(normalize(vNormal), normalize(uSunDir));
            float cloudDay = 1.0 - smoothstep(0.30, -0.30, cloudNdl) * 0.9;
            gl_FragColor.a *= cloudMod * uOpacity * cloudDay;`
          );
      };

      const mesh = new THREE.Mesh(geo, mat);
      mesh.rotation.y = layer.ry;
      mesh.renderOrder = 2;
      mesh.layers.set(LAYERS.ENTIRE_SCENE);
      cloudGroup.add(mesh);
      cloudEntries.push({ mesh, sKey: layer.sKey });
    });
  });

  // Load planet + night lights GLB
  let planetTimeUniform = null;
  let planetSunUniform = null;
  const dracoLoader = new DRACOLoader();
  dracoLoader.setDecoderPath('https://www.gstatic.com/draco/versioned/decoders/1.5.5/');
  const gltfLoader = new GLTFLoader();
  gltfLoader.setCrossOrigin('anonymous');
  gltfLoader.setDRACOLoader(dracoLoader);

  const findFirstMesh = (root) => {
    let found = null;
    root.traverse((obj) => {
      if (!found && obj.isMesh) found = obj;
    });
    return found;
  };

  let entryActive = false;
  let entryElapsed = 0;
  const ENTRY_DUR = 1.4;
  let startScale = prefersReduced ? 1 : 0.72;
  worldGroup.scale.setScalar(startScale);

  gltfLoader.load(
    PLANET_LIGHTS_GLB,
    (lightsGltf) => {
      const lightsMesh = findFirstMesh(lightsGltf.scene);
      const nightTex = lightsMesh && lightsMesh.material ? lightsMesh.material.map : blackTex;

      gltfLoader.load(
        PLANET_GLB,
        (planetGltf) => {
          const planetMesh = findFirstMesh(planetGltf.scene);
          if (!planetMesh) {
            onError(new Error('No mesh found inside planet.glb'));
            return;
          }

          planetMesh.geometry.computeBoundingSphere();
          const bs = planetMesh.geometry.boundingSphere;
          if (bs && bs.center.length() > 0.001) {
            planetMesh.geometry.translate(-bs.center.x, -bs.center.y, -bs.center.z);
            planetMesh.geometry.computeBoundingSphere();
          }
          const rawRadius = planetMesh.geometry.boundingSphere.radius || 1;
          planetMesh.scale.setScalar(CONFIG.planetRadius / rawRadius);
          planetMesh.position.set(0, 0, 0);

          const baseMat = planetMesh.material.clone();
          baseMat.metalness = 0;
          baseMat.roughness = 1;
          baseMat.envMapIntensity = 0;
          baseMat.extensions = { ...(baseMat.extensions || {}), derivatives: true };
          baseMat.customProgramCacheKey = () => 'orbitops-planet-v1';
          baseMat.onBeforeCompile = (shader) => {
            shader.uniforms.time = { value: 0 };
            shader.uniforms.uSunDir = { value: activeSunDir };
            shader.uniforms.noiseScale = { value: 30 };
            shader.uniforms.speedX = { value: 1.5 };
            shader.uniforms.speedY = { value: 2.0 };
            shader.uniforms.speedZ = { value: 2.5 };
            shader.uniforms.rimColor = { value: hexToVec3(CONFIG.rimColor) };
            shader.uniforms.rimPower = { value: CONFIG.rimPower };
            shader.uniforms.nightBlendTexture = { value: nightTex };
            shader.uniforms.nightLights = { value: CONFIG.nightLights };
            shader.uniforms.terrainDepth = { value: CONFIG.terrainDepth };
            shader.uniforms.terrainShade = { value: CONFIG.terrainShade };
            shader.uniforms.oceanGlint = { value: CONFIG.oceanGlint };
            shader.uniforms.oceanDeep = { value: CONFIG.oceanDeep };
            shader.uniforms.oceanFlow = { value: CONFIG.oceanFlow };
            shader.uniforms.oceanFlowSpeed = { value: CONFIG.oceanFlowSpeed };
            shader.uniforms.oceanFlowScale = { value: CONFIG.oceanFlowScale };
            planetTimeUniform = shader.uniforms.time;
            planetSunUniform = shader.uniforms.uSunDir;

            shader.vertexShader =
              'varying vec2 vCustomUv;\n' +
              shader.vertexShader.replace(/void\s+main\s*\(\s*\)\s*\{/, 'void main() {\n  vCustomUv = uv;');

            shader.fragmentShader =
              `varying vec2 vCustomUv;
              uniform float time; uniform vec3 uSunDir; uniform float noiseScale;
              uniform float speedX; uniform float speedY; uniform float speedZ;
              uniform vec3 rimColor; uniform float rimPower;
              uniform sampler2D nightBlendTexture; uniform float nightLights;
              uniform float terrainDepth; uniform float terrainShade;
              uniform float oceanGlint; uniform float oceanDeep;
              uniform float oceanFlow; uniform float oceanFlowSpeed; uniform float oceanFlowScale;
              ${SNOISE}\n` +
              shader.fragmentShader.replace(
                '#include <dithering_fragment>',
                `#include <dithering_fragment>
                vec3 normalizedNormal = normalize(vNormal);
                vec3 viewDir = normalize(vViewPosition);
                float rim = 1.0 - max(dot(viewDir, normalizedNormal), 0.0);
                rim = pow(rim, rimPower); rim = pow(rim, 1.5); rim *= 0.72;
                vec3 currentColor = gl_FragColor.rgb;
                float blueDom = currentColor.b - max(currentColor.r, currentColor.g);
                float waterMask = clamp(smoothstep(-0.005, 0.03, blueDom), 0.0, 1.0);
                float shimmer = snoise(vec3(vCustomUv.x * noiseScale + time * speedX, vCustomUv.y * noiseScale - time * speedY, time * speedZ));
                gl_FragColor.rgb += waterMask * shimmer * 0.025;
                float fT = time * oceanFlowSpeed * 4.0;
                float fS = 4.0 * oceanFlowScale;
                float warp = snoise(vec3(vCustomUv.x * fS - fT * 0.5, vCustomUv.y * fS + fT * 0.4, fT * 0.5));
                float flow = snoise(vec3(vCustomUv.x * fS * 2.0 + fT * 0.6 + warp, vCustomUv.y * fS * 2.0 - fT * 0.5, fT * 0.7));
                flow = warp * 0.6 + flow * 0.4;
                gl_FragColor.rgb += waterMask * flow * 0.12 * oceanFlow;
                gl_FragColor.rgb = mix(gl_FragColor.rgb, vec3(0.01, 0.06, 0.16), waterMask * oceanDeep);
                vec3 finalColor = mix(gl_FragColor.rgb, rimColor, rim);
                gl_FragColor = vec4(finalColor, 1.0);
                vec3 surfPos = -vViewPosition;
                float terrH = dot(texture2D(map, vCustomUv).rgb, vec3(0.299, 0.587, 0.114));
                vec3 sigX = dFdx(surfPos), sigY = dFdy(surfPos);
                vec3 vR1 = cross(sigY, normalizedNormal), vR2 = cross(normalizedNormal, sigX);
                float fDet = dot(sigX, vR1);
                vec3 vGrad = sign(fDet) * (dFdx(terrH) * vR1 + dFdy(terrH) * vR2);
                vec3 bumpedNormal = normalize(abs(fDet) * normalizedNormal - terrainDepth * vGrad);
                vec3 shadeNormal = mix(bumpedNormal, normalizedNormal, waterMask);
                vec3 cityLights = texture2D(nightBlendTexture, vCustomUv).rgb * gl_FragColor.rgb * nightLights;
                vec3 viewSunDir = normalize(uSunDir);
                float ndl = dot(normalizedNormal, viewSunDir);
                float dayAmt = smoothstep(-0.05, 0.35, ndl);
                float relief = dot(shadeNormal, viewSunDir) - ndl;
                gl_FragColor.rgb *= clamp(1.0 + relief * terrainShade * dayAmt, 0.55, 1.55);
                float nightFactor  = smoothstep(0.18, -0.30, ndl);
                float lightsFactor = smoothstep(0.30, -0.35, ndl);
                gl_FragColor.rgb = mix(gl_FragColor.rgb, gl_FragColor.rgb * 0.22, nightFactor);
                gl_FragColor.rgb += cityLights * lightsFactor;
                vec3 halfDir = normalize(viewSunDir + viewDir);
                float ripple = snoise(vec3(vCustomUv * 240.0, time * 4.0));
                float ndh = max(dot(normalizedNormal, halfDir) + ripple * 0.02, 0.0);
                float glint = pow(ndh, 140.0);
                gl_FragColor.rgb += glint * waterMask * dayAmt * oceanGlint * vec3(1.0, 0.97, 0.88);`
              );
          };

          planetMesh.material = baseMat;
          planetMesh.layers.set(LAYERS.ENTIRE_SCENE);
          planetGroup.add(planetMesh);

          cloudGroup.visible = true;
          if (!prefersReduced) {
            entryActive = true;
            entryElapsed = 0;
          } else {
            worldGroup.scale.setScalar(1);
          }
          onReady();
        },
        undefined,
        onError
      );
    },
    undefined,
    onError
  );

  // Pointer raycasting for hover + click
  const raycaster = new THREE.Raycaster();
  const pointerNdc = new THREE.Vector2(-10, -10);
  let pointerClient = { x: 0, y: 0 };
  let downPos = null;

  const tmpWorldPos = new THREE.Vector3();
  const tmpWorldNormal = new THREE.Vector3();
  const tmpCamVec = new THREE.Vector3();
  const tmpQuat = new THREE.Quaternion();
  const tmpSunLocal = new THREE.Vector3();
  const tmpProj = new THREE.Vector3();

  function pickRegionAtPointer() {
    raycaster.setFromCamera(pointerNdc, camera);
    const hits = raycaster.intersectObjects(hitMeshes, false);
    for (const hit of hits) {
      const id = hit.object.userData.regionId;
      const obj = regionObjects[id];
      if (!obj) continue;
      obj.anchor.getWorldPosition(tmpWorldPos);
      tmpWorldNormal.copy(obj.localNormal).applyQuaternion(planetGroup.getWorldQuaternion(tmpQuat)).normalize();
      tmpCamVec.copy(camera.position).sub(tmpWorldPos).normalize();
      // Ignore back-facing regions behind the globe horizon
      if (tmpWorldNormal.dot(tmpCamVec) > 0.06) {
        return { id, worldPos: tmpWorldPos.clone() };
      }
    }
    return null;
  }

  function handlePointerMove(e) {
    const rect = canvas.getBoundingClientRect();
    pointerClient = { x: e.clientX, y: e.clientY };
    pointerNdc.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    pointerNdc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;

    if (isUserDragging) {
      if (hoveredRegionId !== null) {
        hoveredRegionId = null;
        canvas.style.cursor = 'grabbing';
        onHoverRegion(null, null);
      }
      return;
    }

    const hit = pickRegionAtPointer();
    const nextId = hit ? hit.id : null;
    if (nextId !== hoveredRegionId) {
      hoveredRegionId = nextId;
      updateMarkerHighlights();
    }
    if (nextId) {
      canvas.style.cursor = 'pointer';
      onHoverRegion(nextId, { x: pointerClient.x, y: pointerClient.y });
    } else {
      canvas.style.cursor = 'grab';
      onHoverRegion(null, null);
    }
  }

  function handlePointerDown(e) {
    downPos = { x: e.clientX, y: e.clientY };
    canvas.style.cursor = 'grabbing';
  }

  function handlePointerUp(e) {
    canvas.style.cursor = hoveredRegionId ? 'pointer' : 'grab';
    if (!downPos) return;
    const dist = Math.hypot(e.clientX - downPos.x, e.clientY - downPos.y);
    downPos = null;
    if (dist < 6) {
      const hit = pickRegionAtPointer();
      if (hit) {
        selectedRegionId = hit.id;
        focusRegion(hit.id);
        updateMarkerHighlights();
        onSelectRegion(hit.id);
      }
    }
  }

  function handlePointerLeave() {
    hoveredRegionId = null;
    updateMarkerHighlights();
    onHoverRegion(null, null);
  }

  canvas.style.cursor = 'grab';
  canvas.addEventListener('pointermove', handlePointerMove);
  canvas.addEventListener('pointerdown', handlePointerDown);
  canvas.addEventListener('pointerup', handlePointerUp);
  canvas.addEventListener('pointerleave', handlePointerLeave);

  function updateMarkerHighlights() {
    for (const [id, obj] of Object.entries(regionObjects)) {
      const isSelected = id === selectedRegionId;
      const isHovered = id === hoveredRegionId;
      const scale = isSelected ? 1.55 : isHovered ? 1.32 : obj.status === 'critical' ? 1.28 : 1.0;
      obj.ringMesh.scale.setScalar(scale);
      obj.coreMesh.scale.setScalar(isSelected ? 1.45 : isHovered ? 1.25 : 1.0);
      obj.ringMat.uniforms.uBoost.value = isSelected ? 1.0 : isHovered ? 0.65 : obj.status === 'critical' ? 0.85 : 0.0;
    }
    for (const arc of arcEntries) {
      const connected = selectedRegionId && (arc.from === selectedRegionId || arc.to === selectedRegionId);
      const baseOp = arc.status === 'critical' ? 0.65 : arc.status === 'degraded' ? 0.45 : 0.2;
      arc.mat.uniforms.uOpacity.value = connected ? Math.max(baseOp, 0.58) : selectedRegionId ? baseOp * 0.4 : baseOp;
    }
  }

  function updateTelemetry(snapshot) {
    if (!snapshot) return;
    for (const region of snapshot.regions) {
      const obj = regionObjects[region.id];
      if (!obj) continue;
      obj.status = region.status;
      const col = STATUS_COLORS[region.status] ?? STATUS_COLORS.healthy;
      obj.ringMat.uniforms.uColor.value.copy(col);
      obj.coreMat.color.copy(col);
      obj.ringMat.uniforms.uSpeed.value =
        region.status === 'critical' ? 1.15 : region.status === 'degraded' ? 0.72 : 0.42;
    }
    const linkMap = Object.fromEntries((snapshot.links || []).map((l) => [l.id, l]));
    for (const arc of arcEntries) {
      const l = linkMap[arc.id];
      if (!l) continue;
      arc.status = l.status;
      arc.mat.uniforms.uColor.value.copy(STATUS_ARC_COLORS[l.status] ?? STATUS_ARC_COLORS.healthy);
      arc.mat.uniforms.uSpeed.value =
        l.status === 'critical' ? arc.baseSpeed * 2.2 : l.status === 'degraded' ? arc.baseSpeed * 1.4 : arc.baseSpeed;
    }
    updateMarkerHighlights();
  }

  function focusRegion(regionId, dist = 5.4) {
    const obj = regionObjects[regionId];
    if (!obj) return;
    selectedRegionId = regionId;
    updateMarkerHighlights();

    const startDir = camera.position.clone().normalize();
    const startDist = camera.position.length();
    const targetDir = obj.localNormal
      .clone()
      .applyQuaternion(planetGroup.getWorldQuaternion(tmpQuat))
      .normalize();

    flyState = {
      startDir,
      targetDir,
      startDist,
      targetDist: clamp(dist, controls.minDistance, controls.maxDistance),
      elapsed: 0,
      dur: prefersReduced ? 0.01 : 0.95,
    };
  }

  function resetView() {
    selectedRegionId = null;
    updateMarkerHighlights();
    const startDir = camera.position.clone().normalize();
    const startDist = camera.position.length();
    const targetDir = new THREE.Vector3(homeDirLocal.x, homeDirLocal.y, homeDirLocal.z)
      .applyQuaternion(planetGroup.getWorldQuaternion(tmpQuat))
      .normalize();
    flyState = {
      startDir,
      targetDir,
      startDist,
      targetDist: 6.5,
      elapsed: 0,
      dur: prefersReduced ? 0.01 : 0.85,
    };
  }

  function setDpr(nextDpr) {
    activeDpr = clamp(nextDpr, 0.75, dprCap);
    renderer.setPixelRatio(activeDpr);
    renderer.setSize(width, height, false);
    torusComposer.setPixelRatio(activeDpr);
    torusComposer.setSize(width, height);
    bloomComposer.setPixelRatio(activeDpr);
    bloomComposer.setSize(width, height);
    finalComposer.setPixelRatio(activeDpr);
    finalComposer.setSize(width, height);
    uRes.set(width * activeDpr, height * activeDpr);
  }

  function handleResize() {
    width = window.innerWidth;
    height = window.innerHeight;
    dprCap = Math.min(window.devicePixelRatio || 1, 2);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    setDpr(Math.min(activeDpr, dprCap));
  }
  window.addEventListener('resize', handleResize);

  // Project a region's screen coords for external callers
  function getRegionScreenPosition(regionId) {
    const obj = regionObjects[regionId];
    if (!obj) return null;
    obj.anchor.getWorldPosition(tmpProj);
    tmpProj.project(camera);
    return {
      x: (tmpProj.x * 0.5 + 0.5) * width,
      y: (-tmpProj.y * 0.5 + 0.5) * height,
      visible: tmpProj.z < 1,
    };
  }

  // Render loop + adaptive DPR + perf metrics
  let rafId = 0;
  let lastTime = performance.now();
  let planetTime = 0;
  let cloudTime = 0;
  let starTime = 0;
  let fxTime = 0;

  let fpsFrames = 0;
  let fpsAccum = 0;
  let perfReportAt = 0;
  let disposed = false;

  const slerpVec = new THREE.Vector3();

  function animate(now) {
    if (disposed) return;
    rafId = requestAnimationFrame(animate);

    const rawMs = now - lastTime;
    const dt = Math.min(rawMs * 0.001, 0.05);
    lastTime = now;

    planetTime += dt / 12;
    cloudTime += dt / 20;
    starTime += dt;
    fxTime += dt;

    if (planetTimeUniform) planetTimeUniform.value = planetTime;
    for (let i = 0; i < cloudTimeUniforms.length; i++) cloudTimeUniforms[i].value = cloudTime;
    starMat.uniforms.uTime.value = starTime;

    for (const obj of Object.values(regionObjects)) {
      obj.ringMat.uniforms.uTime.value = fxTime;
    }
    for (const arc of arcEntries) {
      arc.mat.uniforms.uTime.value = fxTime;
    }

    // One-time subtle scale-in entrance
    if (entryActive) {
      entryElapsed += dt;
      const t = clamp(entryElapsed / ENTRY_DUR, 0, 1);
      const eased = 1 - Math.pow(1 - t, 3);
      worldGroup.scale.setScalar(startScale + (1 - startScale) * eased);
      if (t >= 1) {
        entryActive = false;
        worldGroup.scale.setScalar(1);
      }
    }

    // Smooth camera fly-to animation
    if (flyState) {
      flyState.elapsed += dt;
      const t = clamp(flyState.elapsed / flyState.dur, 0, 1);
      const eased = 1 - Math.pow(1 - t, 3);
      slerpVec.copy(flyState.startDir).lerp(flyState.targetDir, eased).normalize();
      const d = flyState.startDist + (flyState.targetDist - flyState.startDist) * eased;
      camera.position.copy(slerpVec.multiplyScalar(d));
      if (t >= 1) flyState = null;
    }

    // Gentle planet rotation when idle & autoRotate enabled
    if (autoRotate && !isUserDragging && !flyState && !selectedRegionId) {
      planetGroup.rotation.y += dt * CONFIG.spin;
    }
    for (let i = 0; i < cloudEntries.length; i++) {
      cloudEntries[i].mesh.rotation.y += dt * CONFIG[cloudEntries[i].sKey];
    }

    // Keep UTC sun terminator accurately locked to Earth's rotation & camera
    if (liveTerminator) {
      const { dir } = getUtcSunDirection(new Date());
      tmpSunLocal.set(dir.x, dir.y, dir.z);
      tmpSunLocal.applyQuaternion(planetGroup.getWorldQuaternion(tmpQuat)).normalize();
      tmpSunLocal.transformDirection(camera.matrixWorldInverse).normalize();
      activeSunDir.copy(tmpSunLocal);
    } else {
      activeSunDir.copy(studioSunDir);
    }
    if (planetSunUniform) planetSunUniform.value.copy(activeSunDir);
    for (let i = 0; i < cloudSunUniforms.length; i++) {
      cloudSunUniforms[i].value.copy(activeSunDir);
    }

    glowMesh.quaternion.copy(camera.quaternion);
    controls.update();

    renderer.info.reset();
    camera.layers.set(LAYERS.TORUS_SCENE);
    torusComposer.render();
    finalPass.uniforms.torusTexture.value = torusComposer.readBuffer.texture;

    camera.layers.set(LAYERS.BLOOM_SCENE);
    bloomComposer.render();
    finalPass.uniforms.bloomTexture.value = bloomComposer.readBuffer.texture;

    camera.layers.set(LAYERS.ENTIRE_SCENE);
    finalComposer.render();

    // Perf tracking & adaptive DPR
    fpsFrames++;
    fpsAccum += rawMs;
    if (now - perfReportAt >= 750) {
      const avgMs = fpsAccum / Math.max(fpsFrames, 1);
      const fps = Math.round(1000 / Math.max(avgMs, 1));
      if (adaptiveDpr && now > 4500) {
        if (fps < 32 && activeDpr > 1.0) {
          setDpr(Math.max(1.0, activeDpr - 0.25));
        } else if (fps > 56 && activeDpr < dprCap) {
          setDpr(Math.min(dprCap, activeDpr + 0.25));
        }
      }
      onPerfUpdate({
        fps,
        frameMs: Math.round(avgMs * 10) / 10,
        dpr: Math.round(activeDpr * 100) / 100,
        drawCalls: renderer.info.render.calls,
        triangles: renderer.info.render.triangles,
        utcSun: getUtcSunDirection(new Date()),
      });
      fpsFrames = 0;
      fpsAccum = 0;
      perfReportAt = now;
    }
  }

  rafId = requestAnimationFrame(animate);

  return {
    updateTelemetry,
    focusRegion,
    resetView,
    setSelectedRegion(regionId) {
      selectedRegionId = regionId;
      updateMarkerHighlights();
    },
    setAutoRotate(enabled) {
      autoRotate = Boolean(enabled);
    },
    setLiveTerminator(enabled) {
      liveTerminator = Boolean(enabled);
    },
    setShowArcs(enabled) {
      showArcs = Boolean(enabled);
      arcGroup.visible = showArcs;
    },
    setAdaptiveDpr(enabled) {
      adaptiveDpr = Boolean(enabled);
      if (!adaptiveDpr) setDpr(dprCap);
    },
    getRegionScreenPosition,
    dispose() {
      disposed = true;
      cancelAnimationFrame(rafId);
      window.removeEventListener('resize', handleResize);
      canvas.removeEventListener('pointermove', handlePointerMove);
      canvas.removeEventListener('pointerdown', handlePointerDown);
      canvas.removeEventListener('pointerup', handlePointerUp);
      canvas.removeEventListener('pointerleave', handlePointerLeave);
      controls.dispose();
      renderer.dispose();
    },
  };
}
