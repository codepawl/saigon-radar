import { latLngToWorld } from '../shared/geo.js';

export interface CameraPreset {
  id: string;
  label: string;
  eye: [number, number, number];
  target: [number, number, number];
}

const Q1_CENTER = latLngToWorld(10.7745, 106.7010);
const BASON_CENTER = { x: 105.0, z: -27.2 };
const L81_CENTER = latLngToWorld(10.7949, 106.7219);
const CHOLON_CENTER = latLngToWorld(10.7525, 106.6635);
const THUTHIEM_PORTAL = latLngToWorld(10.7684, 106.7034);

export const CAMERA_PRESETS: readonly CameraPreset[] = [
  {
    id: 'overview',
    label: 'Overview',
    eye: [Q1_CENTER.x - 165, 165, Q1_CENTER.z + 245],
    target: [Q1_CENTER.x + 38, 4, Q1_CENTER.z - 42],
  },
  {
    id: 'q1',
    label: 'District 1 & Ben Thanh',
    eye: [Q1_CENTER.x - 52, 46, Q1_CENTER.z + 64],
    target: [Q1_CENTER.x + 4, 2, Q1_CENTER.z - 4],
  },
  {
    id: 'bason',
    label: 'Ba Son Bridge',
    eye: [BASON_CENTER.x - 36, 21, BASON_CENTER.z + 42],
    target: [BASON_CENTER.x + 2, 4.5, BASON_CENTER.z],
  },
  {
    id: 'thuthiem',
    label: 'Thu Thiem Tunnel',
    eye: [THUTHIEM_PORTAL.x - 26, 28, THUTHIEM_PORTAL.z + 36],
    target: [THUTHIEM_PORTAL.x + 12, 1, THUTHIEM_PORTAL.z - 6],
  },
  {
    id: 'landmark81',
    label: 'Landmark 81',
    eye: [L81_CENTER.x - 58, 42, L81_CENTER.z + 68],
    target: [L81_CENTER.x, 12, L81_CENTER.z],
  },
  {
    id: 'cholon',
    label: 'Cholon',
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

function clampTargetX(value: number): number {
  return clamp(value, -460, 440);
}

function clampTargetZ(value: number): number {
  return clamp(value, -360, 340);
}

function orbitFromEyeTarget(eye: readonly [number, number, number], target: readonly [number, number, number]): OrbitCameraState {
  const dx = eye[0] - target[0];
  const dy = eye[1] - target[1];
  const dz = eye[2] - target[2];
  const distance = Math.max(8, Math.hypot(dx, dy, dz));
  const yaw = Math.atan2(dx, dz);
  const pitch = clamp(Math.asin(clamp(dy / distance, -0.99, 0.99)), 0.14, 1.48);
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

export type RideCameraMode = 'chase' | 'front' | 'side' | 'orbit' | 'aerial' | 'wide';
export type WaitStopCameraMode = 'curb' | 'street' | 'aerial';

export interface RideTargetPose {
  x: number;
  y: number;
  z: number;
  headingRad: number;
}

export interface WaitStopTarget {
  stopX: number;
  stopY: number;
  stopZ: number;
  lookAtX: number;
  lookAtZ: number;
  mode: WaitStopCameraMode;
}

export class SaigonCameraRig {
  current: OrbitCameraState;
  desired: OrbitCameraState;
  private followTarget: [number, number, number] | null = null;
  private rideTarget: RideTargetPose | null = null;
  private rideMode: RideCameraMode = 'chase';
  private waitStopTarget: WaitStopTarget | null = null;
  private waitStopMode: WaitStopCameraMode = 'curb';
  private rideOrbitYawOffset = 0.68;
  private activeKeys = new Set<string>();
  private pointers = new Map<number, { x: number; y: number }>();
  private primaryDragMode: 'pan' | 'orbit' | null = null;
  private pointerDownTimeMs = 0;
  private dragMoved = false;
  private lastTapTimeMs = 0;
  private prevPinchDist = 0;
  private prevPinchAngle = 0;
  private prevPinchCenterY = 0;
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
    this.rideTarget = null;
    this.waitStopTarget = null;
    const nextState = orbitFromEyeTarget(preset.eye, preset.target);
    let yawDelta = nextState.yaw - this.current.yaw;
    while (yawDelta > Math.PI) yawDelta -= Math.PI * 2;
    while (yawDelta < -Math.PI) yawDelta += Math.PI * 2;
    nextState.yaw = this.current.yaw + yawDelta;
    this.desired = nextState;
    return true;
  }

  flyToPoint(x: number, z: number, distance = 58, targetPitch?: number): void {
    this.desired.target = [clampTargetX(x), 1.5, clampTargetZ(z)];
    this.desired.distance = clamp(distance, 10, 450);
    this.desired.pitch =
      typeof targetPitch === 'number'
        ? clamp(targetPitch, 0.25, 1.35)
        : clamp(this.desired.pitch, 0.25, 1.05);
  }

  zoomBy(factor: number): void {
    this.desired.distance = clamp(this.desired.distance * factor, 10, 450);
  }

  toggleTiltMode(): void {
    const isTopDown = this.desired.pitch > 1.08;
    this.desired.pitch = isTopDown ? 0.56 : 1.38;
  }

  resetNorth(): void {
    // Wrap yaw to shortest turn toward 0
    const wrapped = Math.atan2(Math.sin(this.desired.yaw), Math.cos(this.desired.yaw));
    this.current.yaw = wrapped;
    this.desired.yaw = 0;
  }

  getOrientationState(): { yaw: number; isTopDown: boolean } {
    return {
      yaw: this.current.yaw,
      isTopDown: this.desired.pitch > 1.08,
    };
  }

  setFollowTarget(x: number | null, z: number | null): void {
    if (x === null || z === null) {
      this.followTarget = null;
      return;
    }
    this.rideTarget = null;
    this.followTarget = [x, 1.2, z];
    this.rideTarget = null;
    this.waitStopTarget = null;
    this.desired.target = [x, 1.2, z];
    if (this.desired.distance > 75) {
      this.desired.distance = 34;
      this.desired.pitch = 0.45;
    }
  }

  setRideTarget(pose: RideTargetPose | null, mode?: RideCameraMode): void {
    if (mode) {
      this.rideMode = mode;
    }
    if (!pose) {
      this.rideTarget = null;
      return;
    }
    this.followTarget = null;
    this.waitStopTarget = null;
    this.rideTarget = pose;
  }

  setWaitStopTarget(target: WaitStopTarget | null): void {
    if (!target) {
      this.waitStopTarget = null;
      return;
    }
    this.followTarget = null;
    this.rideTarget = null;
    this.waitStopMode = target.mode;
    this.waitStopTarget = target;
  }

  getWaitStopMode(): WaitStopCameraMode {
    return this.waitStopMode;
  }

  setRideMode(mode: RideCameraMode): void {
    this.rideMode = mode;
  }

  getRideMode(): RideCameraMode {
    return this.rideMode;
  }

  private panByPixels(dx: number, dy: number): void {
    this.followTarget = null;
    this.rideTarget = null;
    this.waitStopTarget = null;
    this.onUserInteraction?.();
    const panScale = this.desired.distance * 0.00145;
    const rightX = Math.cos(this.desired.yaw);
    const rightZ = -Math.sin(this.desired.yaw);
    const forwardX = -Math.sin(this.desired.yaw);
    const forwardZ = -Math.cos(this.desired.yaw);
    this.desired.target[0] = clampTargetX(this.desired.target[0] - rightX * dx * panScale + forwardX * dy * panScale);
    this.desired.target[2] = clampTargetZ(this.desired.target[2] - rightZ * dx * panScale + forwardZ * dy * panScale);
  }

  attach(canvas: HTMLCanvasElement, onClickPick: (clientX: number, clientY: number) => void): () => void {
    const syncTwoFingerBaseline = () => {
      const pair = Array.from(this.pointers.values());
      if (pair.length !== 2) return;
      const dx = pair[1].x - pair[0].x;
      const dy = pair[1].y - pair[0].y;
      this.prevPinchDist = Math.max(10, Math.hypot(dx, dy));
      this.prevPinchAngle = Math.atan2(dy, dx);
      this.prevPinchCenterY = (pair[0].y + pair[1].y) * 0.5;
    };

    const onPointerDown = (event: PointerEvent) => {
      this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (canvas.setPointerCapture) {
        try {
          canvas.setPointerCapture(event.pointerId);
        } catch {
          // Ignore synthetic pointer events
        }
      }
      if (this.pointers.size === 1) {
        this.dragMoved = false;
        this.pointerDownTimeMs = performance.now();
        const wantsOrbit = event.button === 2 || event.shiftKey || event.altKey || event.metaKey;
        this.primaryDragMode = wantsOrbit ? 'orbit' : 'pan';
      } else if (this.pointers.size === 2) {
        this.dragMoved = true;
        this.primaryDragMode = null;
        syncTwoFingerBaseline();
      }
    };

    const onPointerMove = (event: PointerEvent) => {
      const previous = this.pointers.get(event.pointerId);
      if (!previous) return;
      const dx = event.clientX - previous.x;
      const dy = event.clientY - previous.y;
      this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });

      if (this.pointers.size === 2) {
        const pair = Array.from(this.pointers.values());
        const spanX = pair[1].x - pair[0].x;
        const spanY = pair[1].y - pair[0].y;
        const dist = Math.max(10, Math.hypot(spanX, spanY));
        const angle = Math.atan2(spanY, spanX);
        const centerY = (pair[0].y + pair[1].y) * 0.5;

        // 2-finger pinch zoom
        if (this.prevPinchDist > 0) {
          const ratio = this.prevPinchDist / dist;
          this.desired.distance = clamp(this.desired.distance * ratio, 10, 450);
        }

        // 2-finger twist yaw orbit
        let dAngle = angle - this.prevPinchAngle;
        if (dAngle > Math.PI) dAngle -= Math.PI * 2;
        if (dAngle < -Math.PI) dAngle += Math.PI * 2;
        this.desired.yaw += dAngle;

        // 2-finger vertical drag pitch tilt
        const dCenterY = centerY - this.prevPinchCenterY;
        this.desired.pitch = clamp(this.desired.pitch + dCenterY * 0.005, 0.14, 1.48);

        this.prevPinchDist = dist;
        this.prevPinchAngle = angle;
        this.prevPinchCenterY = centerY;
        return;
      }

      if (this.pointers.size === 1) {
        if (Math.hypot(dx, dy) > 2.5) {
          this.dragMoved = true;
        }
        if (this.primaryDragMode === 'orbit') {
          this.desired.yaw -= dx * 0.0055;
          this.desired.pitch = clamp(this.desired.pitch + dy * 0.005, 0.14, 1.48);
        } else if (this.primaryDragMode === 'pan') {
          this.panByPixels(dx, dy);
        }
      }
    };

    const onPointerUpOrCancel = (event: PointerEvent) => {
      const wasQuickSingleTap =
        event.type === 'pointerup' &&
        this.pointers.size === 1 &&
        !this.dragMoved &&
        event.button === 0 &&
        performance.now() - this.pointerDownTimeMs < 350;

      this.pointers.delete(event.pointerId);
      if (canvas.hasPointerCapture?.(event.pointerId)) {
        try {
          canvas.releasePointerCapture(event.pointerId);
        } catch {
          // Ignore
        }
      }

      if (this.pointers.size === 1) {
        this.primaryDragMode = 'pan';
      } else if (this.pointers.size === 0) {
        this.primaryDragMode = null;
      }

      if (wasQuickSingleTap) {
        const now = performance.now();
        if (event.pointerType === 'touch' && now - this.lastTapTimeMs < 280) {
          this.zoomBy(0.62);
          this.lastTapTimeMs = 0;
          return;
        }
        this.lastTapTimeMs = now;
        onClickPick(event.clientX, event.clientY);
      }
    };

    const onDoubleClick = (event: MouseEvent) => {
      event.preventDefault();
      this.zoomBy(0.62);
    };

    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      if (event.ctrlKey) {
        // Trackpad pinch-to-zoom on macOS/Chrome
        const factor = Math.exp(event.deltaY * 0.009);
        this.desired.distance = clamp(this.desired.distance * factor, 10, 450);
        return;
      }

      const isTrackpadTwoFinger =
        event.deltaMode === 0 &&
        (Math.abs(event.deltaX) > 0 || Math.abs(event.deltaY) < 48 || !Number.isInteger(event.deltaY));

      if (isTrackpadTwoFinger) {
        if (event.shiftKey || event.altKey) {
          this.desired.yaw -= event.deltaX * 0.0045;
          this.desired.pitch = clamp(this.desired.pitch + event.deltaY * 0.0045, 0.14, 1.48);
        } else {
          // Natural trackpad panning across Saigon
          this.panByPixels(-event.deltaX * 1.1, -event.deltaY * 1.1);
        }
        return;
      }

      // Traditional discrete mouse wheel zooms smoothly
      const factor = Math.exp(event.deltaY * 0.0014);
      this.desired.distance = clamp(this.desired.distance * factor, 10, 450);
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
    canvas.addEventListener('pointerup', onPointerUpOrCancel);
    canvas.addEventListener('pointercancel', onPointerUpOrCancel);
    canvas.addEventListener('dblclick', onDoubleClick);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('contextmenu', onContextMenu);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);

    return () => {
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUpOrCancel);
      canvas.removeEventListener('pointercancel', onPointerUpOrCancel);
      canvas.removeEventListener('dblclick', onDoubleClick);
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
      this.rideTarget = null;
      this.onUserInteraction?.();
      const rightX = Math.cos(this.desired.yaw);
      const rightZ = -Math.sin(this.desired.yaw);
      const forwardX = -Math.sin(this.desired.yaw);
      const forwardZ = -Math.cos(this.desired.yaw);
      this.desired.target[0] = clampTargetX(
        this.desired.target[0] + (forwardX * moveForward + rightX * moveRight) * moveStep,
      );
      this.desired.target[2] = clampTargetZ(
        this.desired.target[2] + (forwardZ * moveForward + rightZ * moveRight) * moveStep,
      );
    }

    if (this.rideTarget) {
      const targetPose = this.rideTarget;
      this.desired.target[0] = targetPose.x;
      this.desired.target[1] = targetPose.y + 0.45;
      this.desired.target[2] = targetPose.z;

      const behindYaw = Math.atan2(-Math.cos(targetPose.headingRad), Math.sin(targetPose.headingRad));
      let desiredYaw = behindYaw;
      let desiredPitch = 0.34;
      let desiredDistance = 12.5;

      if (this.rideMode === 'front') {
        desiredYaw = Math.atan2(Math.cos(targetPose.headingRad), -Math.sin(targetPose.headingRad));
        desiredPitch = 0.32;
        desiredDistance = 12.0;
      } else if (this.rideMode === 'side') {
        desiredYaw = behindYaw + Math.PI * 0.32;
        desiredPitch = 0.54;
        desiredDistance = 14.5;
      } else if (this.rideMode === 'orbit') {
        this.rideOrbitYawOffset += dtSeconds * 0.24;
        desiredYaw = behindYaw + this.rideOrbitYawOffset;
        desiredPitch = 0.44;
        desiredDistance = 18.0;
      } else if (this.rideMode === 'aerial') {
        desiredYaw = behindYaw + 0.48;
        desiredPitch = 0.78;
        desiredDistance = 48.0;
      } else if (this.rideMode === 'wide') {
        desiredYaw = behindYaw + 0.72;
        desiredPitch = 0.44;
        desiredDistance = 84.0;
      }

      const currentWrapped = Math.atan2(Math.sin(this.desired.yaw), Math.cos(this.desired.yaw));
      let yawDifference = desiredYaw - currentWrapped;
      while (yawDifference > Math.PI) yawDifference -= Math.PI * 2;
      while (yawDifference < -Math.PI) yawDifference += Math.PI * 2;
      this.desired.yaw = this.desired.yaw + yawDifference;
      this.desired.pitch = desiredPitch;
      this.desired.distance = desiredDistance;
    } else if (this.waitStopTarget) {
      const waitTarget = this.waitStopTarget;
      const offsetX = waitTarget.lookAtX - waitTarget.stopX;
      const offsetZ = waitTarget.lookAtZ - waitTarget.stopZ;
      const offsetLength = Math.hypot(offsetX, offsetZ);
      const directionX = offsetLength > 0.1 ? offsetX / offsetLength : 1;
      const directionZ = offsetLength > 0.1 ? offsetZ / offsetLength : 0;
      const lookYaw = Math.atan2(-directionX, -directionZ);

      let targetLead = 2.0;
      let desiredYaw = lookYaw + 0.18;
      let desiredPitch = 0.30;
      let desiredDistance = 14.5;
      let targetHeightOffset = 0.45;

      if (waitTarget.mode === 'street') {
        targetLead = 6.0;
        desiredYaw = lookYaw + 0.28;
        desiredPitch = 0.44;
        desiredDistance = 22.0;
        targetHeightOffset = 0.5;
      } else if (waitTarget.mode === 'aerial') {
        targetLead = 9.0;
        desiredYaw = lookYaw + 0.45;
        desiredPitch = 0.78;
        desiredDistance = 54.0;
        targetHeightOffset = 0.4;
      }

      this.desired.target[0] = waitTarget.stopX + directionX * targetLead;
      this.desired.target[1] = waitTarget.stopY + targetHeightOffset;
      this.desired.target[2] = waitTarget.stopZ + directionZ * targetLead;

      const currentWrapped = Math.atan2(Math.sin(this.desired.yaw), Math.cos(this.desired.yaw));
      let yawDifference = desiredYaw - currentWrapped;
      while (yawDifference > Math.PI) yawDifference -= Math.PI * 2;
      while (yawDifference < -Math.PI) yawDifference += Math.PI * 2;
      this.desired.yaw = this.desired.yaw + yawDifference;
      this.desired.pitch = desiredPitch;
      this.desired.distance = desiredDistance;
    } else if (this.followTarget) {
      this.desired.target[0] = this.followTarget[0];
      this.desired.target[1] = this.followTarget[1];
      this.desired.target[2] = this.followTarget[2];
    }

    const isInteracting = this.pointers.size > 0 || this.activeKeys.size > 0;
    const dampingRate = isInteracting ? 14 : 7.8;
    const alpha = 1 - Math.exp(-dampingRate * Math.min(0.1, dtSeconds));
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
