import { latLngToWorld } from '../shared/geo.js';

export interface CameraPreset {
  id: string;
  label: string;
  eye: [number, number, number];
  target: [number, number, number];
}

const Q1_CENTER = latLngToWorld(10.7745, 106.7010);
const BASON_CENTER = latLngToWorld(10.7815, 106.7094);
const L81_CENTER = latLngToWorld(10.7949, 106.7219);
const CHOLON_CENTER = latLngToWorld(10.7525, 106.6635);

export const CAMERA_PRESETS: readonly CameraPreset[] = [
  {
    id: 'overview',
    label: 'Toàn cảnh',
    eye: [Q1_CENTER.x - 165, 165, Q1_CENTER.z + 245],
    target: [Q1_CENTER.x + 38, 4, Q1_CENTER.z - 42],
  },
  {
    id: 'q1',
    label: 'Quận 1 & Bến Thành',
    eye: [Q1_CENTER.x - 52, 46, Q1_CENTER.z + 64],
    target: [Q1_CENTER.x + 4, 2, Q1_CENTER.z - 4],
  },
  {
    id: 'bason',
    label: 'Cầu Ba Son',
    eye: [BASON_CENTER.x - 42, 26, BASON_CENTER.z + 48],
    target: [BASON_CENTER.x + 4, 3, BASON_CENTER.z],
  },
  {
    id: 'landmark81',
    label: 'Landmark 81',
    eye: [L81_CENTER.x - 58, 42, L81_CENTER.z + 68],
    target: [L81_CENTER.x, 12, L81_CENTER.z],
  },
  {
    id: 'cholon',
    label: 'Chợ Lớn',
    eye: [CHOLON_CENTER.x - 56, 44, CHOLON_CENTER.z + 68],
    target: [CHOLON_CENTER.x, 1, CHOLON_CENTER.z],
  },
];

export interface OrbitCameraState {
  yaw: number;
  pitch: number;
  distance: number;
  target: [number, number, number];
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.max(minimum, Math.min(maximum, value));
}

function orbitFromEyeTarget(eye: readonly [number, number, number], target: readonly [number, number, number]): OrbitCameraState {
  const dx = eye[0] - target[0];
  const dy = eye[1] - target[1];
  const dz = eye[2] - target[2];
  const distance = Math.max(8, Math.hypot(dx, dy, dz));
  const yaw = Math.atan2(dx, dz);
  const pitch = clamp(Math.asin(clamp(dy / distance, -0.99, 0.99)), 0.08, 1.48);
  return {
    yaw,
    pitch,
    distance,
    target: [target[0], target[1], target[2]],
  };
}

export function eyeFromOrbitState(state: OrbitCameraState): [number, number, number] {
  const cosPitch = Math.cos(state.pitch);
  return [
    state.target[0] + state.distance * cosPitch * Math.sin(state.yaw),
    state.target[1] + state.distance * Math.sin(state.pitch),
    state.target[2] + state.distance * cosPitch * Math.cos(state.yaw),
  ];
}

export class SaigonCameraRig {
  current: OrbitCameraState;
  desired: OrbitCameraState;
  private followTarget: [number, number, number] | null = null;
  private activeKeys = new Set<string>();
  private draggingMode: 'orbit' | 'pan' | null = null;
  private lastPointerX = 0;
  private lastPointerY = 0;
  private dragMoved = false;
  onUserInteraction?: () => void;

  constructor(initialPresetId = 'overview') {
    const preset = CAMERA_PRESETS.find(item => item.id === initialPresetId) ?? CAMERA_PRESETS[0];
    this.current = orbitFromEyeTarget(preset.eye, preset.target);
    this.desired = {
      ...this.current,
      target: [...this.current.target],
    };
  }

  flyToPreset(presetId: string): boolean {
    const preset = CAMERA_PRESETS.find(item => item.id === presetId);
    if (!preset) return false;
    this.followTarget = null;
    this.desired = orbitFromEyeTarget(preset.eye, preset.target);
    return true;
  }

  flyToPoint(x: number, z: number, distance = 58): void {
    this.desired.target = [clamp(x, -750, 750), 1.5, clamp(z, -750, 750)];
    this.desired.distance = clamp(distance, 14, 520);
    this.desired.pitch = clamp(this.desired.pitch, 0.25, 1.05);
  }

  setFollowTarget(x: number | null, z: number | null): void {
    if (x === null || z === null) {
      this.followTarget = null;
      return;
    }
    this.followTarget = [x, 1.2, z];
    this.desired.target = [x, 1.2, z];
    if (this.desired.distance > 75) {
      this.desired.distance = 38;
      this.desired.pitch = 0.45;
    }
  }

  attach(canvas: HTMLCanvasElement, onClickPick: (clientX: number, clientY: number) => void): () => void {
    const onPointerDown = (event: PointerEvent) => {
      this.lastPointerX = event.clientX;
      this.lastPointerY = event.clientY;
      this.dragMoved = false;
      this.draggingMode = event.button === 2 || event.shiftKey ? 'pan' : 'orbit';
      canvas.setPointerCapture(event.pointerId);
    };

    const onPointerMove = (event: PointerEvent) => {
      if (!this.draggingMode) return;
      const dx = event.clientX - this.lastPointerX;
      const dy = event.clientY - this.lastPointerY;
      if (Math.hypot(dx, dy) > 3) {
        this.dragMoved = true;
      }
      this.lastPointerX = event.clientX;
      this.lastPointerY = event.clientY;

      if (this.draggingMode === 'orbit') {
        this.desired.yaw -= dx * 0.0055;
        this.desired.pitch = clamp(this.desired.pitch + dy * 0.005, 0.08, 1.48);
      } else {
        this.followTarget = null;
        this.onUserInteraction?.();
        const panScale = this.desired.distance * 0.0014;
        const rightX = Math.cos(this.desired.yaw);
        const rightZ = -Math.sin(this.desired.yaw);
        const forwardX = -Math.sin(this.desired.yaw);
        const forwardZ = -Math.cos(this.desired.yaw);
        this.desired.target[0] = clamp(this.desired.target[0] - rightX * dx * panScale + forwardX * dy * panScale, -750, 750);
        this.desired.target[2] = clamp(this.desired.target[2] - rightZ * dx * panScale + forwardZ * dy * panScale, -750, 750);
      }
    };

    const onPointerUp = (event: PointerEvent) => {
      const wasOrbitClick = !this.dragMoved && event.button === 0;
      this.draggingMode = null;
      if (canvas.hasPointerCapture(event.pointerId)) {
        canvas.releasePointerCapture(event.pointerId);
      }
      if (wasOrbitClick) {
        onClickPick(event.clientX, event.clientY);
      }
    };

    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const factor = Math.exp(event.deltaY * 0.0012);
      this.desired.distance = clamp(this.desired.distance * factor, 10, 620);
    };

    const onContextMenu = (event: MouseEvent) => {
      event.preventDefault();
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
      this.activeKeys.add(event.code);
    };

    const onKeyUp = (event: KeyboardEvent) => {
      this.activeKeys.delete(event.code);
    };

    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('contextmenu', onContextMenu);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);

    return () => {
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('wheel', onWheel);
      canvas.removeEventListener('contextmenu', onContextMenu);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }

  step(dtSeconds: number): { eye: [number, number, number]; target: [number, number, number]; near: number; far: number; fov: number } {
    const moveStep = this.desired.distance * 0.75 * dtSeconds;
    let moveForward = 0;
    let moveRight = 0;
    if (this.activeKeys.has('KeyW') || this.activeKeys.has('ArrowUp')) moveForward += 1;
    if (this.activeKeys.has('KeyS') || this.activeKeys.has('ArrowDown')) moveForward -= 1;
    if (this.activeKeys.has('KeyD') || this.activeKeys.has('ArrowRight')) moveRight += 1;
    if (this.activeKeys.has('KeyA') || this.activeKeys.has('ArrowLeft')) moveRight -= 1;

    if (moveForward !== 0 || moveRight !== 0) {
      this.followTarget = null;
      this.onUserInteraction?.();
      const rightX = Math.cos(this.desired.yaw);
      const rightZ = -Math.sin(this.desired.yaw);
      const forwardX = -Math.sin(this.desired.yaw);
      const forwardZ = -Math.cos(this.desired.yaw);
      this.desired.target[0] = clamp(
        this.desired.target[0] + (forwardX * moveForward + rightX * moveRight) * moveStep,
        -750,
        750,
      );
      this.desired.target[2] = clamp(
        this.desired.target[2] + (forwardZ * moveForward + rightZ * moveRight) * moveStep,
        -750,
        750,
      );
    }

    if (this.followTarget) {
      this.desired.target[0] = this.followTarget[0];
      this.desired.target[1] = this.followTarget[1];
      this.desired.target[2] = this.followTarget[2];
    }

    const alpha = 1 - Math.exp(-9 * Math.min(0.1, dtSeconds));
    this.current.yaw += (this.desired.yaw - this.current.yaw) * alpha;
    this.current.pitch += (this.desired.pitch - this.current.pitch) * alpha;
    this.current.distance += (this.desired.distance - this.current.distance) * alpha;
    this.current.target[0] += (this.desired.target[0] - this.current.target[0]) * alpha;
    this.current.target[1] += (this.desired.target[1] - this.current.target[1]) * alpha;
    this.current.target[2] += (this.desired.target[2] - this.current.target[2]) * alpha;

    return {
      eye: eyeFromOrbitState(this.current),
      target: [this.current.target[0], this.current.target[1], this.current.target[2]],
      near: Math.max(0.8, this.current.distance * 0.015),
      far: 2400,
      fov: 44,
    };
  }
}
