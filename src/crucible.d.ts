declare module '@codepawlhq/crucible' {
  export interface CrucibleGeometryLike {
    positions: Float32Array;
    normals: Float32Array;
    indices: Uint32Array;
    colors?: Float32Array;
  }

  export function box(): CrucibleGeometryLike;
  export function cylinder(): CrucibleGeometryLike;
  export function sphere(): CrucibleGeometryLike;
  export function torus(): CrucibleGeometryLike;

  export function projectToScreen(
    frame: {
      eye: [number, number, number];
      target: [number, number, number];
      up?: [number, number, number];
      fov?: number;
      near?: number;
      far?: number;
    },
    point: [number, number, number],
    width: number,
    height: number,
    options?: { world?: boolean },
  ): { x: number; y: number; depth: number; inFront: boolean };

  export class CrucibleRenderer {
    constructor(canvas: HTMLCanvasElement, parts: unknown[], options?: Record<string, unknown>);
    resize(): void;
    setBackground(color: [number, number, number] | [number, number, number, number] | null): void;
    updateParts(parts: unknown[], options?: { shadows?: boolean; checks?: boolean }): number;
    replaceParts(parts: unknown[], options?: Record<string, unknown>): number;
    render(frame: Record<string, unknown>): void;
    dispose(): void;
  }
}
