<script lang="ts">
  import { onMount } from "svelte";
  import * as THREE from "three";
  import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
  import { world } from "./world-store.svelte";
  import type { WorldShape } from "./world";

  type SceneContext = {
    renderer: THREE.WebGLRenderer;
    scene: THREE.Scene;
    camera: THREE.PerspectiveCamera;
    controls: OrbitControls;
    meshes: Map<string, THREE.Mesh>;
    geometries: Map<WorldShape, THREE.BufferGeometry>;
    ground: THREE.Mesh;
    grid: THREE.GridHelper;
  };

  const DEFAULT_CAMERA = new THREE.Vector3(7.5, 6.5, 12);
  const DEFAULT_TARGET = new THREE.Vector3(0, 1.3, 0);

  let host: HTMLDivElement;
  let canvas: HTMLCanvasElement;
  let ctx = $state<SceneContext | null>(null);

  const raycaster = new THREE.Raycaster();
  const pointerNdc = new THREE.Vector2();

  function createGeometry(shape: WorldShape): THREE.BufferGeometry {
    switch (shape) {
      case "sphere":
        return new THREE.SphereGeometry(0.5, 40, 28);
      case "cylinder":
        return new THREE.CylinderGeometry(0.5, 0.5, 1, 36);
      case "cone":
        return new THREE.ConeGeometry(0.5, 1, 36);
      case "torus":
        return new THREE.TorusGeometry(0.45, 0.18, 20, 52);
      case "octahedron":
        return new THREE.OctahedronGeometry(0.6, 0);
      case "dodecahedron":
        return new THREE.DodecahedronGeometry(0.55, 0);
      case "box":
      default:
        return new THREE.BoxGeometry(1, 1, 1);
    }
  }

  function geometryFor(
    context: SceneContext,
    shape: WorldShape,
  ): THREE.BufferGeometry {
    const cached = context.geometries.get(shape);
    if (cached) return cached;
    const geometry = createGeometry(shape);
    context.geometries.set(shape, geometry);
    return geometry;
  }

  function createMaterial(color: string): THREE.MeshStandardMaterial {
    return new THREE.MeshStandardMaterial({
      color: new THREE.Color(color),
      roughness: 0.32,
      metalness: 0.18,
      emissive: new THREE.Color(color),
      emissiveIntensity: 0.06,
    });
  }

  function resetView(): void {
    const context = ctx;
    if (!context) return;
    context.camera.position.copy(DEFAULT_CAMERA);
    context.controls.target.copy(DEFAULT_TARGET);
    context.controls.update();
  }

  onMount(() => {
    const renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      powerPreference: "high-performance",
    });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;

    const scene = new THREE.Scene();

    const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 220);
    camera.position.copy(DEFAULT_CAMERA);

    const controls = new OrbitControls(camera, canvas);
    controls.target.copy(DEFAULT_TARGET);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.minDistance = 3;
    controls.maxDistance = 36;
    controls.maxPolarAngle = Math.PI * 0.49;
    controls.update();

    scene.add(new THREE.HemisphereLight(0xbcd4ff, 0x0b1220, 1.15));

    const keyLight = new THREE.DirectionalLight(0xffffff, 2.6);
    keyLight.position.set(9, 15, 7);
    keyLight.castShadow = true;
    keyLight.shadow.mapSize.set(2048, 2048);
    keyLight.shadow.camera.near = 0.5;
    keyLight.shadow.camera.far = 45;
    keyLight.shadow.camera.left = -18;
    keyLight.shadow.camera.right = 18;
    keyLight.shadow.camera.top = 18;
    keyLight.shadow.camera.bottom = -18;
    keyLight.shadow.bias = -0.0004;
    scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight(0x60a5fa, 0.7);
    rimLight.position.set(-10, 6, -8);
    scene.add(rimLight);

    const ground = new THREE.Mesh(
      new THREE.CircleGeometry(24, 72),
      new THREE.MeshStandardMaterial({
        color: 0x101b30,
        roughness: 0.94,
        metalness: 0.06,
      }),
    );
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    scene.add(ground);

    const grid = new THREE.GridHelper(48, 48, 0x1d4ed8, 0x1c2f4a);
    grid.position.y = 0.002;
    const gridMaterial = grid.material as THREE.LineBasicMaterial;
    gridMaterial.transparent = true;
    gridMaterial.opacity = 0.42;
    scene.add(grid);

    const resize = (): void => {
      const width = host.clientWidth || 1;
      const height = host.clientHeight || 1;
      renderer.setSize(width, height, false);
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
    };
    resize();
    const resizeObserver = new ResizeObserver(resize);
    resizeObserver.observe(host);

    const clock = new THREE.Clock();
    const animate = (): void => {
      const delta = Math.min(clock.getDelta(), 0.1);
      const alpha = 1 - Math.exp(-10 * delta);

      for (const mesh of meshes.values()) {
        const target = mesh.userData.targetPosition as
          | THREE.Vector3
          | undefined;
        if (target) mesh.position.lerp(target, alpha);

        const targetScale = mesh.userData.targetScale as number | undefined;
        if (typeof targetScale === "number") {
          const next = THREE.MathUtils.lerp(mesh.scale.x, targetScale, alpha);
          mesh.scale.setScalar(next);
        }
      }

      controls.update();
      renderer.render(scene, camera);
    };
    renderer.setAnimationLoop(animate);

    let pointerDownX = 0;
    let pointerDownY = 0;

    const onPointerDown = (event: PointerEvent): void => {
      pointerDownX = event.clientX;
      pointerDownY = event.clientY;
    };

    const onPointerUp = (event: PointerEvent): void => {
      if (Math.hypot(event.clientX - pointerDownX, event.clientY - pointerDownY) > 5) {
        return;
      }
      const rect = canvas.getBoundingClientRect();
      pointerNdc.set(
        ((event.clientX - rect.left) / rect.width) * 2 - 1,
        -((event.clientY - rect.top) / rect.height) * 2 + 1,
      );
      raycaster.setFromCamera(pointerNdc, camera);
      const hit = raycaster.intersectObjects([...meshes.values()], false)[0];
      world.select(
        hit ? (hit.object.userData.objectId as string) : null,
      );
    };

    canvas.addEventListener("pointerdown", onPointerDown);
    canvas.addEventListener("pointerup", onPointerUp);

    const meshes = new Map<string, THREE.Mesh>();

    const context: SceneContext = {
      renderer,
      scene,
      camera,
      controls,
      meshes,
      geometries: new Map(),
      ground,
      grid,
    };
    ctx = context;

    return () => {
      resizeObserver.disconnect();
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointerup", onPointerUp);
      renderer.setAnimationLoop(null);
      controls.dispose();

      for (const mesh of meshes.values()) {
        scene.remove(mesh);
        (mesh.material as THREE.Material).dispose();
      }
      for (const geometry of context.geometries.values()) {
        geometry.dispose();
      }
      ground.geometry.dispose();
      (ground.material as THREE.Material).dispose();
      grid.geometry.dispose();
      gridMaterial.dispose();
      renderer.dispose();
      ctx = null;
    };
  });

  // Sync the declarative world store into the imperative Three.js scene. The
  // effect tracks objects, environment, and selection; meshes are added,
  // updated, and removed by id so reordering never rebuilds the scene.
  $effect(() => {
    const context = ctx;
    if (!context) return;

    const { scene, meshes } = context;
    const objects = world.objects;
    const environment = world.environment;
    const selectedId = world.selectedId;

    scene.background = new THREE.Color(environment.background);
    scene.fog = environment.fog
      ? new THREE.Fog(environment.background, 18, 46)
      : null;
    context.ground.visible = environment.ground;
    context.grid.visible = environment.ground;

    // Local bookkeeping for this pass, not reactive state.
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const seen = new Set<string>();

    for (const object of objects) {
      seen.add(object.id);

      let mesh = meshes.get(object.id);
      if (!mesh) {
        mesh = new THREE.Mesh(
          geometryFor(context, object.shape),
          createMaterial(object.color),
        );
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        mesh.userData.targetPosition = new THREE.Vector3();
        mesh.userData.shape = object.shape;
        mesh.position.set(
          object.position.x,
          object.position.y,
          object.position.z,
        );
        mesh.scale.setScalar(object.scale);
        meshes.set(object.id, mesh);
        scene.add(mesh);
      }

      if (mesh.userData.shape !== object.shape) {
        mesh.geometry = geometryFor(context, object.shape);
        mesh.userData.shape = object.shape;
      }

      const material = mesh.material as THREE.MeshStandardMaterial;
      material.color.set(object.color);
      material.emissive.set(object.color);
      material.emissiveIntensity =
        object.id === selectedId ? 0.55 : 0.06;

      mesh.userData.objectId = object.id;
      (mesh.userData.targetPosition as THREE.Vector3).set(
        object.position.x,
        object.position.y,
        object.position.z,
      );
      mesh.userData.targetScale = object.scale;
      mesh.rotation.set(
        object.shape === "torus" ? -Math.PI / 2 : 0,
        THREE.MathUtils.degToRad(object.rotation.y),
        0,
      );
    }

    for (const [id, mesh] of meshes) {
      if (seen.has(id)) continue;
      scene.remove(mesh);
      (mesh.material as THREE.Material).dispose();
      meshes.delete(id);
    }
  });
</script>

<div class="canvas-host" bind:this={host}>
  <canvas bind:this={canvas} aria-label="Interactive 3D world preview"></canvas>
  <div class="viewport-tools">
    <button type="button" onclick={resetView}>Reset view</button>
    <span>Drag to orbit · scroll to zoom · click a shape to select</span>
  </div>
</div>

<style>
  .canvas-host {
    position: absolute;
    inset: 0;
    overflow: hidden;
  }

  canvas {
    display: block;
    width: 100%;
    height: 100%;
    cursor: grab;
  }

  canvas:active {
    cursor: grabbing;
  }

  .viewport-tools {
    position: absolute;
    right: 20px;
    bottom: 20px;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 8px 12px;
    border: 1px solid rgba(148, 163, 184, 0.28);
    border-radius: 999px;
    background: rgba(8, 15, 28, 0.72);
    color: #94a3b8;
    font-size: 12px;
    backdrop-filter: blur(10px);
  }

  .viewport-tools button {
    padding: 4px 10px;
    border: 1px solid rgba(148, 163, 184, 0.35);
    border-radius: 999px;
    background: transparent;
    color: #e2e8f0;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
  }

  .viewport-tools button:hover {
    background: rgba(148, 163, 184, 0.16);
  }
</style>
