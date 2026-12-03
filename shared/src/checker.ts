// Hand-written from docs/checker-openapi.yaml. Checkers never import this file (FT-4); the splitter does.
export interface CheckPoint { lat: number; lon: number }
export interface CheckCircle { kind: "circle"; center: CheckPoint; radius_m: number }
export interface CheckQuad { kind: "quad"; corners: [CheckPoint, CheckPoint, CheckPoint, CheckPoint] }
export type CheckArea = CheckCircle | CheckQuad;
export type CheckResult = "INSIDE" | "OUTSIDE";
export interface CheckRequest {
  request_id: string;
  spec_version: number;
  point: CheckPoint;
  area: CheckArea;
}
export interface CheckResponse { request_id: string; spec_version: number; result: CheckResult }
