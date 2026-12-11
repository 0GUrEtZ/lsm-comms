import { useEffect, useRef, type RefObject } from "react";
import { FaceDetector, FilesetResolver, type Detection } from "@mediapipe/tasks-vision";

export interface ClownMaskOverlayProps {
  active: boolean;
  containerRef: RefObject<HTMLDivElement | null>;
  targetIdentity: string;
  targetName: string;
}

interface Point2D {
  x: number;
  y: number;
}

interface FacePose {
  centerX: number;
  centerY: number;
  headRadius: number;
  roll: number;
  rightEye: Point2D;
  leftEye: Point2D;
  nose: Point2D;
  mouth: Point2D;
  tracked: boolean;
}

const TARGET_FPS = 24;
const FRAME_INTERVAL_MS = 1000 / TARGET_FPS;
const SMOOTHING_ALPHA = 0.38;
const LOST_FACE_GRACE_MS = 450;

const WIG_PALETTE = [
  "#ef4444", // red
  "#f97316", // orange
  "#facc15", // yellow
  "#22c55e", // green
  "#06b6d4", // cyan
  "#3b82f6", // blue
  "#8b5cf6", // purple
  "#ec4899", // magenta
] as const;

let faceDetectorPromise: Promise<FaceDetector | null> | null = null;
let resolvedFaceDetector: FaceDetector | null = null;
let activeOverlayCount = 0;
let detectorCloseTimer: number | null = null;
let globalLastVideoTs = 0;

function isSoftwareWebGL(): boolean {
  let gl: WebGLRenderingContext | WebGL2RenderingContext | null = null;
  try {
    const canvas = document.createElement("canvas");
    gl = canvas.getContext("webgl2") || canvas.getContext("webgl");
    if (!gl) return true;
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    if (!ext) return false;
    const renderer = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || "");
    return /swiftshader|llvmpipe|softpipe|mesa offscreen/i.test(renderer);
  } catch {
    return false;
  } finally {
    try {
      gl?.getExtension("WEBGL_lose_context")?.loseContext();
    } catch {
      // ignore
    }
  }
}

function getFaceDetector(): Promise<FaceDetector | null> {
  if (faceDetectorPromise) {
    return faceDetectorPromise;
  }

  faceDetectorPromise = (async () => {
    // On software WebGL (e.g. headless CI/VDI without hardware GPU), skip heavy TFLite WASM
    // so 5+ peer WebRTC streams stay responsive while the animated fallback mask renders smoothly.
    if (isSoftwareWebGL()) {
      return null;
    }

    try {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 60));
      if (activeOverlayCount === 0) {
        faceDetectorPromise = null;
        return null;
      }
      const fileset = await FilesetResolver.forVisionTasks("/mediapipe/wasm");
      let created: FaceDetector | null = null;
      try {
        created = await FaceDetector.createFromOptions(fileset, {
          baseOptions: {
            modelAssetPath: "/mediapipe/blaze_face_short_range.tflite",
            delegate: "GPU",
          },
          runningMode: "VIDEO",
          minDetectionConfidence: 0.4,
        });
      } catch {
        try {
          const origError = console.error;
          console.error = (...args: unknown[]) => {
            const first = typeof args[0] === "string" ? args[0] : "";
            if (first.startsWith("INFO: Created TensorFlow Lite XNNPACK delegate")) {
              console.info(...args);
              return;
            }
            origError.apply(console, args);
          };
          try {
            created = await FaceDetector.createFromOptions(fileset, {
              baseOptions: {
                modelAssetPath: "/mediapipe/blaze_face_short_range.tflite",
                delegate: "CPU",
              },
              runningMode: "VIDEO",
              minDetectionConfidence: 0.4,
            });
          } finally {
            console.error = origError;
          }
        } catch {
          faceDetectorPromise = null;
          return null;
        }
      }

      if (activeOverlayCount === 0) {
        try {
          created?.close();
        } catch {
          // ignore
        }
        resolvedFaceDetector = null;
        faceDetectorPromise = null;
        return null;
      }

      resolvedFaceDetector = created;
      return created;
    } catch {
      resolvedFaceDetector = null;
      faceDetectorPromise = null;
      return null;
    }
  })();

  return faceDetectorPromise;
}

function acquireFaceDetector(): Promise<FaceDetector | null> {
  if (detectorCloseTimer !== null) {
    window.clearTimeout(detectorCloseTimer);
    detectorCloseTimer = null;
  }
  activeOverlayCount += 1;
  return getFaceDetector();
}

function releaseFaceDetector(): void {
  activeOverlayCount = Math.max(0, activeOverlayCount - 1);
  if (activeOverlayCount > 0) return;

  if (detectorCloseTimer !== null) {
    window.clearTimeout(detectorCloseTimer);
  }
  detectorCloseTimer = window.setTimeout(() => {
    detectorCloseTimer = null;
    if (activeOverlayCount > 0) return;
    const det = resolvedFaceDetector;
    resolvedFaceDetector = null;
    faceDetectorPromise = null;
    if (det) {
      try {
        det.close();
      } catch {
        // ignore
      }
    }
  }, 200);
}

function isElementMirrored(el: HTMLElement): boolean {
  try {
    const transform = window.getComputedStyle(el).transform;
    if (!transform || transform === "none") {
      return false;
    }
    if (transform.startsWith("matrix3d(")) {
      const first = Number.parseFloat(transform.slice("matrix3d(".length));
      return Number.isFinite(first) && first < 0;
    }
    if (transform.startsWith("matrix(")) {
      const first = Number.parseFloat(transform.slice("matrix(".length));
      return Number.isFinite(first) && first < 0;
    }
  } catch {
    // Ignore style inspection errors in non-standard environments
  }
  return false;
}

interface CachedOverlayLayout {
  containerW: number;
  containerH: number;
  videoEl: HTMLVideoElement | null;
  boxX: number;
  boxY: number;
  boxW: number;
  boxH: number;
  objectFit: string;
  mirrored: boolean;
}

interface VideoMapper {
  mapPoint: (nx: number, ny: number) => Point2D;
  scaleX: number;
  scaleY: number;
  mirrored: boolean;
}

function createVideoMapper(
  videoWidth: number,
  videoHeight: number,
  layout: CachedOverlayLayout,
): VideoMapper {
  const boxX = layout.boxW > 0 ? layout.boxX : 0;
  const boxY = layout.boxH > 0 ? layout.boxY : 0;
  const boxW = layout.boxW > 0 ? layout.boxW : layout.containerW;
  const boxH = layout.boxH > 0 ? layout.boxH : layout.containerH;

  const videoRatio = videoWidth / videoHeight;
  const boxRatio = boxW / Math.max(boxH, 1);
  const objectFit = layout.objectFit;

  let renderedW = boxW;
  let renderedH = boxH;
  let offsetX = boxX;
  let offsetY = boxY;

  if (objectFit === "cover") {
    if (videoRatio > boxRatio) {
      renderedH = boxH;
      renderedW = boxH * videoRatio;
      offsetX = boxX + (boxW - renderedW) / 2;
      offsetY = boxY;
    } else {
      renderedW = boxW;
      renderedH = boxW / videoRatio;
      offsetX = boxX;
      offsetY = boxY + (boxH - renderedH) / 2;
    }
  } else if (objectFit === "contain" || objectFit === "scale-down") {
    if (videoRatio > boxRatio) {
      renderedW = boxW;
      renderedH = boxW / videoRatio;
      offsetX = boxX;
      offsetY = boxY + (boxH - renderedH) / 2;
    } else {
      renderedH = boxH;
      renderedW = boxH * videoRatio;
      offsetX = boxX + (boxW - renderedW) / 2;
      offsetY = boxY;
    }
  }

  const mirrored = layout.mirrored;

  return {
    mirrored,
    scaleX: renderedW / videoWidth,
    scaleY: renderedH / videoHeight,
    mapPoint: (nx: number, ny: number): Point2D => {
      const clampedX = mirrored ? 1 - nx : nx;
      return {
        x: offsetX + clampedX * renderedW,
        y: offsetY + ny * renderedH,
      };
    },
  };
}

function detectionToPose(
  detection: Detection,
  video: HTMLVideoElement,
  mapper: VideoMapper,
): FacePose | null {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (vw <= 0 || vh <= 0) {
    return null;
  }

  const bbox = detection.boundingBox;
  const kps = detection.keypoints;

  let centerX: number;
  let centerY: number;
  let headRadius: number;

  if (bbox && bbox.width > 0 && bbox.height > 0) {
    const cxNorm = (bbox.originX + bbox.width * 0.5) / vw;
    const cyNorm = (bbox.originY + bbox.height * 0.5) / vh;
    const center = mapper.mapPoint(cxNorm, cyNorm);
    centerX = center.x;
    centerY = center.y;
    const mappedW = bbox.width * mapper.scaleX;
    const mappedH = bbox.height * mapper.scaleY;
    headRadius = Math.max(24, (mappedW + mappedH) * 0.27);
  } else if (kps.length >= 4) {
    const kp0 = kps[0]!;
    const kp1 = kps[1]!;
    const kp2 = kps[2]!;
    const p0 = mapper.mapPoint(kp0.x, kp0.y);
    const p1 = mapper.mapPoint(kp1.x, kp1.y);
    const p2 = mapper.mapPoint(kp2.x, kp2.y);
    const eyeDist = Math.hypot(p1.x - p0.x, p1.y - p0.y);
    centerX = p2.x;
    centerY = p2.y;
    headRadius = Math.max(24, eyeDist * 1.35);
  } else {
    return null;
  }

  // BlazeFace 6 keypoints:
  // 0: right eye, 1: left eye, 2: nose tip, 3: mouth center, 4: right ear, 5: left ear
  const kpRightEye = kps[0];
  const kpLeftEye = kps[1];
  const kpNose = kps[2];
  const kpMouth = kps[3];

  const mappedRightEye = kpRightEye
    ? mapper.mapPoint(kpRightEye.x, kpRightEye.y)
    : { x: centerX - headRadius * 0.34, y: centerY - headRadius * 0.14 };
  const mappedLeftEye = kpLeftEye
    ? mapper.mapPoint(kpLeftEye.x, kpLeftEye.y)
    : { x: centerX + headRadius * 0.34, y: centerY - headRadius * 0.14 };

  // Ensure leftEye is visually on the right side (+X) and rightEye on the left side (-X)
  // so roll stays within [-pi/2, pi/2] regardless of camera mirroring.
  const visualLeft =
    mappedRightEye.x <= mappedLeftEye.x ? mappedRightEye : mappedLeftEye;
  const visualRight =
    mappedRightEye.x <= mappedLeftEye.x ? mappedLeftEye : mappedRightEye;

  const roll = Math.atan2(
    visualRight.y - visualLeft.y,
    Math.max(1, visualRight.x - visualLeft.x),
  );

  const nose = kpNose
    ? mapper.mapPoint(kpNose.x, kpNose.y)
    : { x: centerX, y: centerY + headRadius * 0.08 };
  const mouth = kpMouth
    ? mapper.mapPoint(kpMouth.x, kpMouth.y)
    : { x: centerX, y: centerY + headRadius * 0.44 };

  return {
    centerX,
    centerY,
    headRadius,
    roll,
    rightEye: visualLeft,
    leftEye: visualRight,
    nose,
    mouth,
    tracked: true,
  };
}

function createFallbackPose(
  width: number,
  height: number,
  timeSec: number,
): FacePose {
  const headRadius = Math.max(28, Math.min(width, height) * 0.23);
  const bobY = Math.sin(timeSec * 2.6) * headRadius * 0.06;
  const wobbleRoll = Math.sin(timeSec * 1.9) * 0.055;
  const centerX = width * 0.5;
  const centerY = height * 0.46 + bobY;

  const cos = Math.cos(wobbleRoll);
  const sin = Math.sin(wobbleRoll);
  const offset = (lx: number, ly: number): Point2D => ({
    x: centerX + lx * cos - ly * sin,
    y: centerY + lx * sin + ly * cos,
  });

  return {
    centerX,
    centerY,
    headRadius,
    roll: wobbleRoll,
    rightEye: offset(-headRadius * 0.34, -headRadius * 0.14),
    leftEye: offset(headRadius * 0.34, -headRadius * 0.14),
    nose: offset(0, headRadius * 0.08),
    mouth: offset(0, headRadius * 0.46),
    tracked: false,
  };
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpPoint(a: Point2D, b: Point2D, t: number): Point2D {
  return {
    x: lerp(a.x, b.x, t),
    y: lerp(a.y, b.y, t),
  };
}

function smoothPose(prev: FacePose, next: FacePose, alpha: number): FacePose {
  return {
    centerX: lerp(prev.centerX, next.centerX, alpha),
    centerY: lerp(prev.centerY, next.centerY, alpha),
    headRadius: lerp(prev.headRadius, next.headRadius, alpha),
    roll: lerp(prev.roll, next.roll, alpha),
    rightEye: lerpPoint(prev.rightEye, next.rightEye, alpha),
    leftEye: lerpPoint(prev.leftEye, next.leftEye, alpha),
    nose: lerpPoint(prev.nose, next.nose, alpha),
    mouth: lerpPoint(prev.mouth, next.mouth, alpha),
    tracked: next.tracked,
  };
}

function toLocal(
  point: Point2D,
  centerX: number,
  centerY: number,
  cosNeg: number,
  sinNeg: number,
): Point2D {
  const dx = point.x - centerX;
  const dy = point.y - centerY;
  return {
    x: dx * cosNeg - dy * sinNeg,
    y: dx * sinNeg + dy * cosNeg,
  };
}

function drawFourPointStar(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  outerR: number,
  innerR: number,
  rotation: number,
) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(rotation);
  ctx.beginPath();
  for (let i = 0; i < 8; i++) {
    const r = i % 2 === 0 ? outerR : innerR;
    const angle = (i * Math.PI) / 4;
    const px = Math.cos(angle) * r;
    const py = Math.sin(angle) * r;
    if (i === 0) {
      ctx.moveTo(px, py);
    } else {
      ctx.lineTo(px, py);
    }
  }
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function drawEyeDiamond(
  ctx: CanvasRenderingContext2D,
  eye: Point2D,
  r: number,
  tracked: boolean,
) {
  const w = r * 0.2;
  const h = r * 0.28;

  ctx.save();
  ctx.translate(eye.x, eye.y);

  // Classic cyan-blue painted diamond around eye
  ctx.beginPath();
  ctx.moveTo(0, -h);
  ctx.lineTo(w, 0);
  ctx.lineTo(0, h);
  ctx.lineTo(-w, 0);
  ctx.closePath();

  const grad = ctx.createLinearGradient(0, -h, 0, h);
  grad.addColorStop(0, "rgba(56, 189, 248, 0.85)");
  grad.addColorStop(0.5, "rgba(14, 165, 233, 0.72)");
  grad.addColorStop(1, "rgba(37, 99, 235, 0.88)");

  if (tracked) {
    // Keep center transparent when face-tracked so real eyes stay visible
    ctx.strokeStyle = grad;
    ctx.lineWidth = Math.max(2, r * 0.055);
    ctx.lineJoin = "round";
    ctx.stroke();

    // Small theatrical top/bottom diamond tips
    ctx.fillStyle = "rgba(37, 99, 235, 0.85)";
    ctx.beginPath();
    ctx.arc(0, -h * 1.05, r * 0.045, 0, Math.PI * 2);
    ctx.arc(0, h * 1.05, r * 0.045, 0, Math.PI * 2);
    ctx.fill();
  } else {
    ctx.fillStyle = grad;
    ctx.fill();
    ctx.strokeStyle = "rgba(186, 230, 253, 0.8)";
    ctx.lineWidth = Math.max(1.5, r * 0.03);
    ctx.stroke();

    // Expressive cartoon eye in fallback mode
    ctx.fillStyle = "#ffffff";
    ctx.beginPath();
    ctx.ellipse(0, 0, r * 0.11, r * 0.13, 0, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = "#18181b";
    ctx.beginPath();
    ctx.arc(0, r * 0.01, r * 0.06, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = "#ffffff";
    ctx.beginPath();
    ctx.arc(-r * 0.025, -r * 0.025, r * 0.022, 0, Math.PI * 2);
    ctx.fill();
  }

  ctx.restore();
}

function drawClownMask(
  ctx: CanvasRenderingContext2D,
  pose: FacePose,
  timeSec: number,
) {
  const { centerX, centerY, headRadius: r, roll, tracked } = pose;
  const cosNeg = Math.cos(-roll);
  const sinNeg = Math.sin(-roll);

  const rightEye = toLocal(pose.rightEye, centerX, centerY, cosNeg, sinNeg);
  const leftEye = toLocal(pose.leftEye, centerX, centerY, cosNeg, sinNeg);
  const nose = toLocal(pose.nose, centerX, centerY, cosNeg, sinNeg);
  const mouth = toLocal(pose.mouth, centerX, centerY, cosNeg, sinNeg);

  ctx.save();
  ctx.translate(centerX, centerY);
  ctx.rotate(roll);

  // 1. Theatrical white face base (subtle when tracked so real features remain natural)
  const faceAlpha = tracked ? 0.34 : 0.78;
  const faceGrad = ctx.createRadialGradient(
    0,
    -r * 0.08,
    r * 0.12,
    0,
    r * 0.04,
    r * 0.96,
  );
  faceGrad.addColorStop(0, `rgba(255, 252, 248, ${faceAlpha})`);
  faceGrad.addColorStop(0.72, `rgba(255, 246, 242, ${faceAlpha * 0.85})`);
  faceGrad.addColorStop(1, "rgba(255, 241, 242, 0)");

  ctx.fillStyle = faceGrad;
  ctx.beginPath();
  ctx.ellipse(0, r * 0.06, r * 0.88, r * 0.98, 0, 0, Math.PI * 2);
  ctx.fill();

  // 2. Rosy pink cheek circles
  const cheekY = (nose.y + mouth.y) * 0.48;
  const cheekOffsetX = Math.max(
    r * 0.48,
    Math.abs(leftEye.x - rightEye.x) * 0.68,
  );
  const cheekR = r * 0.23;

  for (const sign of [-1, 1] as const) {
    const cx = sign * cheekOffsetX;
    const cheekGrad = ctx.createRadialGradient(
      cx,
      cheekY,
      cheekR * 0.1,
      cx,
      cheekY,
      cheekR,
    );
    cheekGrad.addColorStop(0, "rgba(251, 113, 133, 0.75)");
    cheekGrad.addColorStop(0.65, "rgba(244, 114, 182, 0.38)");
    cheekGrad.addColorStop(1, "rgba(244, 114, 182, 0)");
    ctx.fillStyle = cheekGrad;
    ctx.beginPath();
    ctx.arc(cx, cheekY, cheekR, 0, Math.PI * 2);
    ctx.fill();
  }

  // 3. Classic blue/cyan diamond eye makeup
  drawEyeDiamond(ctx, rightEye, r, tracked);
  drawEyeDiamond(ctx, leftEye, r, tracked);

  // 4. Arching rainbow curly wig across top & temples
  const wigCurls: Array<{
    angle: number;
    distX: number;
    distY: number;
    radius: number;
    colorIdx: number;
  }> = [];

  // Back/outer crown curls
  const outerCount = 13;
  for (let i = 0; i < outerCount; i++) {
    const t = i / (outerCount - 1);
    const angle = Math.PI * (0.94 + t * 1.12); // ~170deg to 370deg (left temple -> crown -> right temple)
    const puff = 1 + Math.sin(t * Math.PI) * 0.18;
    wigCurls.push({
      angle,
      distX: r * 1.04,
      distY: r * 0.98,
      radius: r * 0.34 * puff,
      colorIdx: i % WIG_PALETTE.length,
    });
  }

  // Front/inner fluffy curls for layered volume
  const innerCount = 9;
  for (let i = 0; i < innerCount; i++) {
    const t = i / (innerCount - 1);
    const angle = Math.PI * (1.02 + t * 0.96);
    wigCurls.push({
      angle,
      distX: r * 0.88,
      distY: r * 0.82,
      radius: r * 0.25,
      colorIdx: (i + 3) % WIG_PALETTE.length,
    });
  }

  for (let i = 0; i < wigCurls.length; i++) {
    const curl = wigCurls[i]!;
    const bounce = Math.sin(timeSec * 3.4 + i * 0.65) * r * 0.025;
    const cx = Math.cos(curl.angle) * curl.distX;
    const cy = Math.sin(curl.angle) * curl.distY - r * 0.12 + bounce;
    const color = WIG_PALETTE[curl.colorIdx]!;

    ctx.save();
    ctx.shadowColor = "rgba(0, 0, 0, 0.28)";
    ctx.shadowBlur = r * 0.08;
    ctx.shadowOffsetY = r * 0.03;

    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(cx, cy, curl.radius, 0, Math.PI * 2);
    ctx.fill();

    // Subtle dark rim for crisp curl separation
    ctx.shadowColor = "transparent";
    ctx.strokeStyle = "rgba(24, 24, 27, 0.22)";
    ctx.lineWidth = Math.max(1.2, r * 0.025);
    ctx.stroke();

    // Warm inner highlight arc
    ctx.strokeStyle = "rgba(255, 255, 255, 0.42)";
    ctx.lineWidth = Math.max(1.5, r * 0.035);
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.arc(
      cx - curl.radius * 0.14,
      cy - curl.radius * 0.14,
      curl.radius * 0.56,
      Math.PI * 1.05,
      Math.PI * 1.72,
    );
    ctx.stroke();
    ctx.restore();
  }

  // 5. Festive red painted upturned clown smile pinned to mouth center
  const smileW = r * 0.44;
  const smileDepth = r * 0.22;
  ctx.save();
  ctx.translate(mouth.x, mouth.y);

  // Soft white theatrical mouth halo
  ctx.strokeStyle = "rgba(255, 255, 255, 0.65)";
  ctx.lineWidth = Math.max(4, r * 0.17);
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.moveTo(-smileW, -smileDepth * 0.32);
  ctx.quadraticCurveTo(0, smileDepth * 1.28, smileW, -smileDepth * 0.32);
  ctx.stroke();

  // Vibrant crimson painted smile
  ctx.strokeStyle = "#e11d48";
  ctx.lineWidth = Math.max(3, r * 0.115);
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.moveTo(-smileW, -smileDepth * 0.32);
  ctx.quadraticCurveTo(0, smileDepth * 1.28, smileW, -smileDepth * 0.32);
  ctx.stroke();

  // Subtle glossy highlight along lower lip curve
  ctx.strokeStyle = "rgba(255, 228, 230, 0.6)";
  ctx.lineWidth = Math.max(1.2, r * 0.03);
  ctx.beginPath();
  ctx.moveTo(-smileW * 0.52, smileDepth * 0.24);
  ctx.quadraticCurveTo(0, smileDepth * 0.68, smileW * 0.52, smileDepth * 0.24);
  ctx.stroke();

  // Upturned corner dimple dots
  ctx.fillStyle = "#be123c";
  ctx.beginPath();
  ctx.arc(-smileW * 1.03, -smileDepth * 0.38, r * 0.045, 0, Math.PI * 2);
  ctx.arc(smileW * 1.03, -smileDepth * 0.38, r * 0.045, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // 6. Big glossy 3D red clown nose pinned to nose tip
  const noseR = r * 0.24;
  ctx.save();
  ctx.translate(nose.x, nose.y);

  ctx.shadowColor = "rgba(136, 19, 55, 0.52)";
  ctx.shadowBlur = noseR * 0.6;
  ctx.shadowOffsetY = noseR * 0.22;

  const noseGrad = ctx.createRadialGradient(
    -noseR * 0.32,
    -noseR * 0.34,
    noseR * 0.08,
    0,
    0,
    noseR,
  );
  noseGrad.addColorStop(0, "#ff6b81");
  noseGrad.addColorStop(0.45, "#ef4444");
  noseGrad.addColorStop(1, "#991b1b");

  ctx.fillStyle = noseGrad;
  ctx.beginPath();
  ctx.arc(0, 0, noseR, 0, Math.PI * 2);
  ctx.fill();

  // Crisp white specular highlight
  ctx.shadowColor = "transparent";
  ctx.fillStyle = "rgba(255, 255, 255, 0.82)";
  ctx.beginPath();
  ctx.ellipse(
    -noseR * 0.32,
    -noseR * 0.32,
    noseR * 0.28,
    noseR * 0.16,
    -0.55,
    0,
    Math.PI * 2,
  );
  ctx.fill();
  ctx.restore();

  // 7. Orbiting confetti stars & dots floating above the wig
  const confettiCount = 8;
  for (let i = 0; i < confettiCount; i++) {
    const phase = timeSec * 1.35 + (i * Math.PI * 2) / confettiCount;
    const orbitAngle = Math.PI + (Math.sin(phase * 0.7) * 0.45 + 0.5) * Math.PI;
    const radiusX = r * (1.28 + (i % 3) * 0.16);
    const radiusY = r * (1.22 + ((i + 1) % 2) * 0.18);
    const cx = Math.cos(orbitAngle) * radiusX;
    const cy =
      Math.sin(orbitAngle) * radiusY - r * 0.26 + Math.sin(phase * 2) * r * 0.08;

    ctx.fillStyle = WIG_PALETTE[i % WIG_PALETTE.length]!;
    if (i % 2 === 0) {
      drawFourPointStar(ctx, cx, cy, r * 0.11, r * 0.042, phase);
    } else {
      ctx.beginPath();
      ctx.arc(cx, cy, r * 0.055, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  ctx.restore();
}

export function ClownMaskOverlay({
  active,
  containerRef,
  targetIdentity,
  targetName,
}: ClownMaskOverlayProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    if (!active) {
      const canvas = canvasRef.current;
      if (canvas) {
        const ctx = canvas.getContext("2d");
        ctx?.clearRect(0, 0, canvas.width, canvas.height);
      }
      return;
    }

    let cancelled = false;
    let rafId = 0;
    let detector: FaceDetector | null = null;
    let lastDrawTime = 0;
    let smoothedPose: FacePose | null = null;
    let lastDetectedAt = 0;
    let observedVideo: HTMLVideoElement | null = null;

    const layout: CachedOverlayLayout = {
      containerW: 0,
      containerH: 0,
      videoEl: null,
      boxX: 0,
      boxY: 0,
      boxW: 0,
      boxH: 0,
      objectFit: "cover",
      mirrored: false,
    };

    let resizeObserver: ResizeObserver | null = null;
    let mutationObserver: MutationObserver | null = null;

    const refreshLayoutCache = () => {
      const container = containerRef.current;
      if (!container) return;

      const containerRect = container.getBoundingClientRect();
      layout.containerW = containerRect.width;
      layout.containerH = containerRect.height;

      const video = container.querySelector("video");
      if (resizeObserver && video !== observedVideo) {
        if (observedVideo) {
          resizeObserver.unobserve(observedVideo);
        }
        observedVideo = video;
        if (video) {
          resizeObserver.observe(video);
        }
      }

      layout.videoEl = video;
      if (video) {
        const videoRect = video.getBoundingClientRect();
        layout.boxX = videoRect.left - containerRect.left;
        layout.boxY = videoRect.top - containerRect.top;
        layout.boxW = videoRect.width;
        layout.boxH = videoRect.height;
        try {
          layout.objectFit = window.getComputedStyle(video).objectFit || "cover";
        } catch {
          layout.objectFit = "cover";
        }
        layout.mirrored = isElementMirrored(video);
      } else {
        layout.boxX = 0;
        layout.boxY = 0;
        layout.boxW = 0;
        layout.boxH = 0;
        layout.objectFit = "cover";
        layout.mirrored = false;
      }
    };

    const containerEl = containerRef.current;
    if (containerEl && typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => {
        refreshLayoutCache();
      });
      resizeObserver.observe(containerEl);
    }
    if (containerEl && typeof MutationObserver !== "undefined") {
      mutationObserver = new MutationObserver(() => {
        refreshLayoutCache();
      });
      mutationObserver.observe(containerEl, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["class", "style"],
      });
    }
    refreshLayoutCache();

    void acquireFaceDetector().then((instance) => {
      if (!cancelled) {
        detector = instance;
      }
    });

    const renderFrame = (now: number) => {
      rafId = 0;
      if (cancelled || document.hidden) {
        return;
      }
      rafId = window.requestAnimationFrame(renderFrame);

      if (lastDrawTime !== 0 && now - lastDrawTime < FRAME_INTERVAL_MS) {
        return;
      }
      lastDrawTime = now;

      const canvas = canvasRef.current;
      if (!canvas || layout.containerW <= 0 || layout.containerH <= 0) {
        return;
      }

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const targetW = Math.round(layout.containerW * dpr);
      const targetH = Math.round(layout.containerH * dpr);

      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }

      const ctx = canvas.getContext("2d");
      if (!ctx) {
        return;
      }

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, layout.containerW, layout.containerH);

      const timeSec = now / 1000;
      let detectedPose: FacePose | null = null;

      const video = layout.videoEl;
      if (
        detector &&
        video &&
        video.isConnected &&
        video.readyState >= 2 &&
        video.videoWidth > 0 &&
        video.videoHeight > 0
      ) {
        try {
          const ts = Math.max(Math.round(now), globalLastVideoTs + 1);
          globalLastVideoTs = ts;
          const result = detector.detectForVideo(video, ts);
          const primary = result.detections?.[0];
          if (primary) {
            const mapper = createVideoMapper(video.videoWidth, video.videoHeight, layout);
            detectedPose = detectionToPose(primary, video, mapper);
          }
        } catch {
          detectedPose = null;
        }
      }

      let activePose: FacePose;
      if (detectedPose) {
        lastDetectedAt = now;
        smoothedPose = smoothedPose
          ? smoothPose(smoothedPose, detectedPose, SMOOTHING_ALPHA)
          : detectedPose;
        activePose = smoothedPose;
      } else if (
        smoothedPose &&
        smoothedPose.tracked &&
        now - lastDetectedAt < LOST_FACE_GRACE_MS
      ) {
        activePose = smoothedPose;
      } else {
        const fallback = createFallbackPose(layout.containerW, layout.containerH, timeSec);
        smoothedPose = smoothedPose
          ? smoothPose(smoothedPose, fallback, 0.25)
          : fallback;
        activePose = smoothedPose;
      }

      drawClownMask(ctx, activePose, timeSec);
    };

    const startLoop = () => {
      if (cancelled || document.hidden || rafId !== 0) return;
      rafId = window.requestAnimationFrame(renderFrame);
    };

    const stopLoop = () => {
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };

    const handleVisibilityChange = () => {
      if (document.hidden) {
        stopLoop();
      } else {
        refreshLayoutCache();
        startLoop();
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    startLoop();

    return () => {
      cancelled = true;
      stopLoop();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      releaseFaceDetector();
      const canvas = canvasRef.current;
      if (canvas) {
        const ctx = canvas.getContext("2d");
        ctx?.clearRect(0, 0, canvas.width, canvas.height);
      }
    };
  }, [active, containerRef]);

  if (!active) {
    return null;
  }

  return (
    <>
      <canvas
        ref={canvasRef}
        data-testid="clown-mask-overlay"
        data-target-identity={targetIdentity}
        aria-label={`Маска клоуна: ${targetName}`}
        className="pointer-events-none absolute inset-0 z-20 h-full w-full"
      />
      <span
        data-testid="clown-mask-badge"
        className="pointer-events-none absolute left-2.5 top-2.5 z-30 inline-flex items-center gap-1 rounded-full border border-rose-300/60 bg-gradient-to-r from-rose-500/95 via-amber-400/95 to-sky-400/95 px-2.5 py-0.5 text-xs font-bold text-zinc-950 shadow-lg animate-lsm-clown-wobble"
      >
        🤡 Клоун
      </span>
    </>
  );
}
