import { useEffect, useRef, type RefObject } from "react";
import type { EnhanceStrength } from "../../shared/model/store";
import "../../styles/super-resolution.css";

type GL = WebGLRenderingContext | WebGL2RenderingContext;
type TimerQuery = {
  TIME_ELAPSED_EXT: number;
  QUERY_RESULT_AVAILABLE_EXT: number;
  createQueryEXT(): object | null;
  beginQueryEXT(target: number, query: object): void;
  endQueryEXT(target: number): void;
  getQueryObjectEXT(query: object, name: number): boolean;
  deleteQueryEXT(query: object): void;
};

export type PictureEnhancementSession = { key: string; enabled: boolean; bypass: boolean };

const RAW_SAMPLE_MS = 600;
const SAMPLE_MS = 1400;
const MIN_COVERAGE = 0.93;
const WARM_UP_LIMIT_MS = 500;
const PIXEL_BUDGET = 1920 * 1080;
const SAMPLE_RESET_EVENTS = ["pause", "seeking", "waiting", "emptied", "resize", "ratechange"];
const STRENGTH: Record<EnhanceStrength, number> = { standard: 0.12, strong: 0.16, extreme: 0.20 };

const FRAGMENT = `
precision mediump float;
VARYING vec2 uv;
uniform sampler2D source;
uniform vec2 texel;
uniform float strength;

void main() {
  vec3 center = SAMPLE(source, uv).rgb;
  vec3 left = SAMPLE(source, uv - vec2(texel.x, 0.0)).rgb;
  vec3 right = SAMPLE(source, uv + vec2(texel.x, 0.0)).rgb;
  vec3 top = SAMPLE(source, uv - vec2(0.0, texel.y)).rgb;
  vec3 bottom = SAMPLE(source, uv + vec2(0.0, texel.y)).rgb;
  float lo = min(center.g, min(min(left.g, right.g), min(top.g, bottom.g)));
  float hi = max(center.g, max(max(left.g, right.g), max(top.g, bottom.g)));
  float weight = -strength * sqrt(clamp(min(lo, 1.0 - hi) / max(hi, 0.001), 0.0, 1.0));
  COLOR = vec4(clamp((center + weight * (left + right + top + bottom)) / (1.0 + 4.0 * weight), 0.0, 1.0), 1.0);
}`;

function shader(gl: GL, kind: number, source: string) {
  const result = gl.createShader(kind);
  if (!result) return null;
  gl.shaderSource(result, source);
  gl.compileShader(result);
  if (gl.getShaderParameter(result, gl.COMPILE_STATUS)) return result;
  gl.deleteShader(result);
  return null;
}

// WebGL 2 fences and the WebGL 1 timer extension both expose nonblocking
// completion. Keep one frame in flight and poll it on the next source frame.
function frameCompletion(gl: GL, gl2: WebGL2RenderingContext | null) {
  if (gl2) {
    let fence: WebGLSync | null = null;
    return {
      begin() {},
      end() {
        fence = gl2.fenceSync(gl2.SYNC_GPU_COMMANDS_COMPLETE, 0);
        if (!fence) throw new Error("Picture enhancement fence unavailable");
      },
      poll() {
        if (!fence) return true;
        const status = gl2.clientWaitSync(fence, 0, 0);
        if (status === gl2.TIMEOUT_EXPIRED) return false;
        if (status === gl2.WAIT_FAILED) throw new Error("Picture enhancement fence failed");
        gl2.deleteSync(fence);
        fence = null;
        return true;
      },
      dispose() { if (fence) gl2.deleteSync(fence); },
    };
  }
  const ext = gl.getExtension("EXT_disjoint_timer_query") as TimerQuery | null;
  const query = ext?.createQueryEXT();
  if (!ext || !query) return null;
  return {
    begin() { ext.beginQueryEXT(ext.TIME_ELAPSED_EXT, query); },
    end() { ext.endQueryEXT(ext.TIME_ELAPSED_EXT); },
    poll() { return ext.getQueryObjectEXT(query, ext.QUERY_RESULT_AVAILABLE_EXT); },
    dispose() { ext.deleteQueryEXT(query); },
  };
}

function createRenderer(canvas: HTMLCanvasElement) {
  const options = { alpha: false, antialias: false, depth: false, stencil: false };
  const gl2 = canvas.getContext("webgl2", options) as WebGL2RenderingContext | null;
  const gl = gl2 ?? (canvas.getContext("webgl", options) as WebGLRenderingContext | null);
  if (!gl) return null;
  const completion = frameCompletion(gl, gl2);
  if (!completion) return null;
  const version = gl2 ? "#version 300 es\n" : "";
  const out = gl2 ? "out" : "varying";
  const input = gl2 ? "in" : "attribute";
  const vertex = shader(gl, gl.VERTEX_SHADER, `${version}
    ${input} vec2 position;
    ${out} vec2 uv;
    void main() {
      gl_Position = vec4(position, 0.0, 1.0);
      uv = vec2(position.x * 0.5 + 0.5, 0.5 - position.y * 0.5);
    }`);
  const fragment = shader(gl, gl.FRAGMENT_SHADER, `${version}
    #define VARYING ${gl2 ? "in" : "varying"}
    #define SAMPLE ${gl2 ? "texture" : "texture2D"}
    #define COLOR ${gl2 ? "color" : "gl_FragColor"}
    ${gl2 ? "out mediump vec4 color;" : ""}
    ${FRAGMENT}`);
  const program = gl.createProgram();
  const points = gl.createBuffer();
  const texture = gl.createTexture();
  const dispose = () => {
    completion.dispose();
    gl.deleteTexture(texture);
    gl.deleteBuffer(points);
    gl.deleteProgram(program);
  };
  if (vertex && fragment && program) {
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.bindAttribLocation(program, 0, "position");
    gl.linkProgram(program);
  }
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!program || !points || !texture || !gl.getProgramParameter(program, gl.LINK_STATUS)) {
    dispose();
    return null;
  }
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, points);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const texel = gl.getUniformLocation(program, "texel");
  const strength = gl.getUniformLocation(program, "strength");
  let width = 0;
  let height = 0;
  return {
    draw(video: HTMLVideoElement, power: EnhanceStrength, validateUpload = false) {
      const w = video.videoWidth;
      const h = video.videoHeight;
      const resized = width !== w || height !== h;
      if (resized) {
        const scale = Math.min(1.5, Math.sqrt(PIXEL_BUDGET / (w * h)));
        canvas.width = Math.round(w * scale);
        canvas.height = Math.round(h * scale);
        gl.viewport(0, 0, canvas.width, canvas.height);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
        gl.uniform2f(texel, 1 / w, 1 / h);
        width = w;
        height = h;
      } else {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, video);
      }
      if ((resized || validateUpload) && gl.getError() !== gl.NO_ERROR) {
        throw new Error("Picture enhancement texture unavailable");
      }
      gl.uniform1f(strength, STRENGTH[power]);
      completion.begin();
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      completion.end();
      gl.flush();
    },
    poll: completion.poll,
    dispose,
  };
}

type Props = {
  videoRef: RefObject<HTMLVideoElement | null>;
  fit: "contain" | "cover";
  strength: EnhanceStrength;
  session: PictureEnhancementSession;
  onStatus: (data: Record<string, unknown>) => void;
};

export default function PictureEnhancementCanvas({ videoRef, fit, strength, session, onStatus }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const options = useRef({ strength, onStatus });
  options.current = { strength, onStatus };

  useEffect(() => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas) return;
    if (session.bypass) {
      canvas.dataset.pictureEnhancement = "original";
      return;
    }
    let renderer: ReturnType<typeof createRenderer> = null;
    let callback: number | undefined;
    let timer = 0;
    let stopped = false;
    let pendingAt: number | null = null;
    let enhanced = false;
    let rawAt = 0;
    let rawFrame = 0;
    let frameMs = 0;
    let probeAt = 0;
    let probeFrame = 0;
    let completed = 0;
    let late = 0;
    let warming = false;
    let suspended = false;
    let resumedAt = 0;
    let previousMediaTime = -1;
    let lastSubmissionTime = 0;
    let lastSubmissionVideoTime = 0;

    const hide = () => {
      if (enhanced) canvas.style.display = "none";
      enhanced = false;
    };
    const reset = () => {
      hide();
      canvas.dataset.pictureEnhancement = "probing";
      rawAt = frameMs = probeAt = completed = late = 0;
      previousMediaTime = -1;
    };
    const stop = () => {
      if (stopped) return;
      stopped = true;
      hide();
      if (callback !== undefined) video.cancelVideoFrameCallback?.(callback);
      window.clearInterval(timer);
      renderer?.dispose();
      canvas.removeEventListener("webglcontextlost", contextLost);
      for (const event of SAMPLE_RESET_EVENTS) video.removeEventListener(event, onReset);
      document.removeEventListener("visibilitychange", onReset);
    };
    const bypass = (reason: string) => {
      session.bypass = true;
      canvas.dataset.pictureEnhancement = "original";
      options.current.onStatus({ mode: "original", reason });
      stop();
    };
    const contextLost = () => bypass("context-lost");
    const onReset = () => {
      if (pendingAt !== null) {
        suspended = true;
        resumedAt = 0;
      }
      reset();
    };
    if (typeof video.requestVideoFrameCallback !== "function") {
      bypass("frame-callback-unavailable");
      return;
    }

    const render = (frame: VideoFrameCallbackMetadata) => {
      if (stopped) return;
      callback = video.requestVideoFrameCallback(drawFrame);
      if (document.hidden || video.seeking || video.paused || video.readyState < 3) return;
      const now = performance.now();
      if (pendingAt !== null) {
        if (!renderer?.poll()) {
          if (!warming && ++late >= 3) bypass("missed-frame-budget");
          return;
        }
        if (!suspended && !warming) completed += 1;
        pendingAt = null;
        warming = false;
        suspended = false;
      }
      if (frame.mediaTime <= previousMediaTime) return;
      previousMediaTime = frame.mediaTime;
      if (!rawAt) {
        rawAt = now;
        rawFrame = frame.presentedFrames;
        return;
      }
      if (!frameMs) {
        const elapsed = now - rawAt;
        if (elapsed < RAW_SAMPLE_MS) return;
        const frameCount = frame.presentedFrames - rawFrame;
        if (frameCount < 6 || !video.videoWidth || !video.videoHeight) return;
        frameMs = elapsed / frameCount;
      }
      const firstProbeFrame = !probeAt;
      if (firstProbeFrame) {
        if (video.videoWidth * video.videoHeight > PIXEL_BUDGET) {
          bypass("resolution-budget");
          return;
        }
        if (!renderer) {
          renderer = createRenderer(canvas);
          if (!renderer) {
            bypass("graphics-unavailable");
            return;
          }
          renderer.draw(video, options.current.strength);
          pendingAt = performance.now();
          warming = true;
          return;
        }
        probeAt = now;
        probeFrame = frame.presentedFrames;
      }
      const elapsed = now - probeAt;
      const check = elapsed >= SAMPLE_MS;
      let coverage = 0;
      if (check) {
        const expected = Math.max(frame.presentedFrames - probeFrame, Math.round(elapsed / frameMs));
        coverage = completed / expected;
        if (coverage < MIN_COVERAGE) {
          bypass("missed-frame-budget");
          return;
        }
        probeAt = now;
        probeFrame = frame.presentedFrames;
        completed = late = 0;
      }
      if (video.videoWidth * video.videoHeight > PIXEL_BUDGET) {
        bypass("resolution-budget");
        return;
      }
      renderer?.draw(video, options.current.strength, firstProbeFrame);
      pendingAt = now;
      lastSubmissionTime = now;
      lastSubmissionVideoTime = video.currentTime;
      if (check && !enhanced) {
        // Draw and reveal in the same rendering cycle. A hidden canvas's
        // previous default framebuffer need not survive compositing.
        canvas.style.display = "block";
        canvas.dataset.pictureEnhancement = "enhanced";
        enhanced = true;
        options.current.onStatus({ mode: "enhanced", coverage: Math.round(coverage * 100), source_fps: Math.round(1000 / frameMs) });
      }
    };
    const drawFrame = (_: number, frame: VideoFrameCallbackMetadata) => {
      try { render(frame); } catch { bypass("graphics-error"); }
    };
    canvas.addEventListener("webglcontextlost", contextLost);
    for (const event of SAMPLE_RESET_EVENTS) video.addEventListener(event, onReset);
    document.addEventListener("visibilitychange", onReset);
    timer = window.setInterval(() => {
      if (video.seeking || video.paused || document.hidden || video.readyState < 3) return;
      const limit = warming ? WARM_UP_LIMIT_MS : Math.max(90, 3 * frameMs);
      const now = performance.now();
      if (suspended && !resumedAt) resumedAt = now;
      if (pendingAt !== null && now - (suspended ? resumedAt : pendingAt) > limit) {
        bypass("missing-frame-completion");
      } else if (enhanced && now - lastSubmissionTime > limit &&
                 video.currentTime - lastSubmissionVideoTime > limit * Math.max(1, video.playbackRate) / 1000) {
        bypass("stale-frame-output");
      }
    }, 50);
    callback = video.requestVideoFrameCallback(drawFrame);
    return stop;
  }, [session, videoRef]);

  return <div className="hg-super-resolution" aria-hidden="true">
    <canvas ref={canvasRef} className={`hg-super-resolution-canvas sr-fit-${fit}`} data-picture-enhancement="probing" />
  </div>;
}
