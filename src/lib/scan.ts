'use client';
/* =========================================================
   "Use my car": a photo becomes a 3D model, or a 3D scan is dropped in.
   Photo → 3D: first the site's own route /api/car3d (TRELLIS on fal.ai, paid,
   only if FAL_KEY is set), otherwise public Hugging Face Spaces (free, open-source models,
   no key), called from the visitor's browser: each visitor uses their own
   free daily GPU time (about 2 minutes a day without a Hugging Face account).
   1. Stable Fast 3D (Stability AI): fast, textured, asks ~60 s of GPU per call
   2. TRELLIS.2 (Microsoft): finer, but asks ~2 × 120 s — only as a fallback
   ========================================================= */
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';

export class QuotaError extends Error {}

const urlOf = (x: unknown): string | null => {
  if (!x) return null;
  if (typeof x === 'string') return /\.(glb|gltf)(\?|$)/i.test(x) || x.startsWith('http') ? x : null;
  if (Array.isArray(x)) { for (const y of x) { const u = urlOf(y); if (u && /\.glb/i.test(u)) return u; } for (const y of x) { const u = urlOf(y); if (u) return u; } return null; }
  const f = x as { url?: string; value?: unknown; path?: string };
  return f.url ?? (f.value ? urlOf(f.value) : null);
};
const isQuota = (e: unknown) => /quota/i.test(String((e as { message?: string })?.message ?? e));

type Step = (i: number) => void;

async function stableFast3d(photo: File, onStep: Step) {
  const { Client, handle_file } = await import('@gradio/client');
  const app = await Client.connect('stabilityai/stable-fast-3d');
  onStep(1);
  // inputs: button label, image, foreground ratio, remesh, vertex count, texture size (the Space's state is kept by the session)
  await app.predict('/run_button', ['Remove Background', handle_file(photo), .85, 'None', -1, 1024]);
  onStep(2);
  const out = await app.predict('/run_button', ['Run', handle_file(photo), .85, 'None', -1, 1024]);
  onStep(3);
  return urlOf(out.data);
}

async function trellis2(photo: File, onStep: Step) {
  const { Client, handle_file } = await import('@gradio/client');
  const app = await Client.connect('microsoft/TRELLIS.2');
  onStep(1);
  const image = ((await app.predict('/preprocess_image', [handle_file(photo)])).data as unknown[])[0];
  const seed = ((await app.predict('/get_seed', [true, 0])).data as number[])[0];
  onStep(2);
  await app.predict('/image_to_3d', [image, seed, '512', 7.5, .7, 10, 5, 7.5, .5, 10, 3, 1, 0, 10, 3]);
  onStep(3);
  return urlOf((await app.predict('/extract_glb', [120000, 1024])).data);
}

/* the photo, made smaller before it travels (servers cap uploads at a few MB) */
async function shrink(photo: File, max = 1024): Promise<Blob> {
  const img = await createImageBitmap(photo);
  const k = Math.min(1, max / Math.max(img.width, img.height));
  const c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
  c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height);
  return new Promise(res => c.toBlob(b => res(b ?? photo), 'image/jpeg', .9));
}

/* 0. the site's own paid route (better model, see /api/car3d) — only when it is switched on */
async function paid(photos: File[], onStep: Step) {
  const body = new FormData();
  for (const [i, p] of photos.entries()) body.append('photo', new File([await shrink(p)], `car-${i}.jpg`, { type: 'image/jpeg' }));
  onStep(1);
  const t = setTimeout(() => onStep(2), 4000), t2 = setTimeout(() => onStep(3), 14000);
  try {
    const res = await fetch('/api/car3d', { method: 'POST', body });
    if (!res.ok) return null; // off, out of credit, limit reached → the free models take over
    return ((await res.json()) as { url?: string }).url ?? null;
  } catch { return null; } finally { clearTimeout(t); clearTimeout(t2); }
}

/** photos → .glb (ArrayBuffer). Several photos (front, back, sides) go to the paid route,
    which uses them all; the free models use the first one. Throws QuotaError when today's free GPU time is used up. */
export async function photoToGlb(photos: File[], onStep: Step): Promise<ArrayBuffer> {
  onStep(0);
  let url: string | null = await paid(photos, onStep), quota = false;
  if (!url) for (const run of [stableFast3d, trellis2]) {
    try { url = await run(photos[0], onStep); if (url) break; }
    catch (e) { console.warn('[my car]', run.name, e); if (isQuota(e)) quota = true; }
  }
  if (!url) throw quota ? new QuotaError('quota') : new Error('No model returned');
  onStep(4);
  const res = await fetch(url);
  if (!res.ok) throw new Error('Download failed');
  return res.arrayBuffer();
}

/** a .glb (from the AI or a scan) → a scene ready for the garage: 4.4 m long, wheels on the floor, centred */
export async function loadCustom(buf: ArrayBuffer): Promise<THREE.Object3D> {
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder); // compressed scans
  const gltf = await loader.parseAsync(buf, '');
  const root = new THREE.Group(); root.add(gltf.scene);
  const box = new THREE.Box3().setFromObject(gltf.scene), size = box.getSize(new THREE.Vector3());
  const s = 4.4 / Math.max(size.x, size.z, 1e-3);
  gltf.scene.scale.setScalar(s);
  const c = box.getCenter(new THREE.Vector3()).multiplyScalar(s);
  gltf.scene.position.set(-c.x, -box.min.y * s, -c.z);
  root.traverse(o => {
    const m = o as THREE.Mesh; if (!m.isMesh) return;
    const mats = (Array.isArray(m.material) ? m.material : [m.material]) as THREE.MeshStandardMaterial[];
    mats.forEach(mt => {
      if (!mt.map) { mt.color?.set('#c9ccd2'); mt.roughness = .45; mt.metalness = .35; } // untextured: satin "scan" finish
      else {
        // AI textures are packed in islands: mipmaps bleed their edges into white seams → sample without them
        for (const t of [mt.map, mt.normalMap, mt.roughnessMap, mt.metalnessMap]) if (t) { t.generateMipmaps = false; t.minFilter = THREE.LinearFilter; t.anisotropy = 1; t.needsUpdate = true; }
        // guessed metal/gloss from a photo reflect the studio lights in patches: keep it a soft, painted look
        mt.metalnessMap = null; mt.roughnessMap = null; mt.metalness = Math.min(mt.metalness ?? 0, .15); mt.roughness = Math.max(mt.roughness ?? 1, .55);
        mt.envMapIntensity = .7; mt.needsUpdate = true;
      }
      mt.side = THREE.FrontSide;
    });
  });
  root.updateMatrixWorld(true);
  return root;
}

/* ---------- "3D scan" look for cars made from a photo ----------
   A single photo gives the AI only one side: the rest is guessed and the colours
   come out blurry. Instead of pretending it is a photo-real car, show it the way
   a scanner does: dark body, glowing edges, scan lines and a sweep that passes over it.
   The photo colours stay visible, faintly. Each mesh keeps its own material for "Photo colours". */
const scanVert = /* glsl */`
  varying vec3 vN; varying vec3 vV; varying vec2 vUv; varying float vY;
  void main() {
    vUv = uv;
    vec4 w = modelMatrix * vec4(position, 1.0);
    vY = w.y;
    vec4 mv = viewMatrix * w;
    vN = normalize(normalMatrix * normal);
    vV = normalize(-mv.xyz);
    gl_Position = projectionMatrix * mv;
  }`;
const scanFrag = /* glsl */`
  uniform sampler2D map; uniform float hasMap; uniform float time;
  varying vec3 vN; varying vec3 vV; varying vec2 vUv; varying float vY;
  void main() {
    vec3 tex = hasMap > .5 ? texture2D(map, vUv).rgb : vec3(.5);
    float lum = dot(tex, vec3(.299, .587, .114));
    vec3 body = mix(vec3(.01, .015, .03), mix(vec3(.12, .2, .28), tex, .35), lum);
    float fres = pow(1.0 - abs(dot(normalize(vN), normalize(vV))), 2.4);
    float lines = smoothstep(.9, 1.0, fract(vY * 22.0)) * .5;
    float sweepY = mod(time * .7, 2.8) - .2;
    float sweep = exp(-pow((vY - sweepY) * 9.0, 2.0));
    vec3 c = body + fres * vec3(.35, .85, 1.0) * 1.05 + lines * vec3(.4, .8, 1.0) * (.25 + fres) + sweep * vec3(1.0, .2, .28);
    gl_FragColor = vec4(c, 1.0);
  }`;
const scanUniforms = { time: { value: 0 } };
export const scanTime = scanUniforms.time;
const photoMats = new WeakMap<THREE.Mesh, THREE.Material | THREE.Material[]>();
export function setScanLook(root: THREE.Object3D, on: boolean) {
  root.traverse(o => {
    const m = o as THREE.Mesh; if (!m.isMesh) return;
    if (!photoMats.has(m)) photoMats.set(m, m.material);
    if (!on) { m.material = photoMats.get(m)!; return; }
    const src = photoMats.get(m)!, first = (Array.isArray(src) ? src[0] : src) as THREE.MeshStandardMaterial;
    m.material = new THREE.ShaderMaterial({
      vertexShader: scanVert, fragmentShader: scanFrag,
      uniforms: { map: { value: first.map ?? null }, hasMap: { value: first.map ? 1 : 0 }, time: scanUniforms.time },
    });
  });
}
