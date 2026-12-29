import { getLutRgbaData } from './lutCatalog'
import type { CaptureFormat, GradeParams, LutEntry, QualityParams } from './types'

const VERT_SRC = `#version 300 es
precision highp float;
in vec2 a_pos;
in vec2 a_uv;
out vec2 v_uv;
void main() {
  gl_Position = vec4(a_pos, 0.0, 1.0);
  v_uv = a_uv;
}
`

// Pass 1: Motion-adaptive temporal denoise in sRGB space (ping-pong history buffer)
const DENOISE_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_current;
uniform sampler2D u_history;
uniform vec2 u_texel;
uniform float u_strength; // 0..1
uniform int u_hasHistory;

void main() {
  vec3 curr = texture(u_current, v_uv).rgb;
  if (u_hasHistory == 0 || u_strength <= 0.001) {
    fragColor = vec4(curr, 1.0);
    return;
  }

  vec3 prev = texture(u_history, v_uv).rgb;

  // Neighborhood-averaged diff prevents sensor shot noise from triggering false motion
  vec3 currAvg = curr * 0.4;
  currAvg += texture(u_current, v_uv + vec2( u_texel.x, 0.0)).rgb * 0.15;
  currAvg += texture(u_current, v_uv + vec2(-u_texel.x, 0.0)).rgb * 0.15;
  currAvg += texture(u_current, v_uv + vec2(0.0,  u_texel.y)).rgb * 0.15;
  currAvg += texture(u_current, v_uv + vec2(0.0, -u_texel.y)).rgb * 0.15;

  vec3 prevAvg = prev * 0.4;
  prevAvg += texture(u_history, v_uv + vec2( u_texel.x, 0.0)).rgb * 0.15;
  prevAvg += texture(u_history, v_uv + vec2(-u_texel.x, 0.0)).rgb * 0.15;
  prevAvg += texture(u_history, v_uv + vec2(0.0,  u_texel.y)).rgb * 0.15;
  prevAvg += texture(u_history, v_uv + vec2(0.0, -u_texel.y)).rgb * 0.15;

  float diff = length(currAvg - prevAvg);
  // Tight threshold keeps moving faces/hands sharp with minimal ghosting
  float threshold = mix(0.025, 0.11, u_strength);
  float motion = smoothstep(threshold * 0.35, threshold, diff);
  float historyWeight = mix(0.84 * u_strength, 0.0, motion);

  fragColor = vec4(mix(curr, prev, historyWeight), 1.0);
}
`

// Pass 2: FidelityFX-inspired 5-tap Contrast-Adaptive Sharpening (CAS)
const CAS_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_image;
uniform vec2 u_texel;
uniform float u_sharpness; // 0..1

void main() {
  vec3 e = texture(u_image, v_uv).rgb;
  if (u_sharpness <= 0.001) {
    fragColor = vec4(e, 1.0);
    return;
  }

  vec3 b = texture(u_image, v_uv + vec2(0.0,  u_texel.y)).rgb;
  vec3 d = texture(u_image, v_uv + vec2(-u_texel.x, 0.0)).rgb;
  vec3 f = texture(u_image, v_uv + vec2( u_texel.x, 0.0)).rgb;
  vec3 h = texture(u_image, v_uv + vec2(0.0, -u_texel.y)).rgb;

  vec3 mn = min(min(min(d, e), min(f, b)), h);
  vec3 mx = max(max(max(d, e), max(f, b)), h);

  vec3 amp = clamp(min(mn, 1.0 - mx) / max(mx, vec3(1e-4)), 0.0, 1.0);
  amp = sqrt(amp);

  // Peak negative lobe weight scaled safely to avoid bright halos on webcams
  float peak = -mix(0.0, 0.19, u_sharpness);
  vec3 w = amp * peak;
  vec3 outCol = (e + (b + d + f + h) * w) / (1.0 + 4.0 * w);

  fragColor = vec4(clamp(outCol, 0.0, 1.0), 1.0);
}
`

// Burst accumulation pass: motion-rejected linear-light running average
const BURST_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_curr;
uniform sampler2D u_ref;
uniform sampler2D u_accum;
uniform float u_frameIndex; // 0 for first frame, 1..N-1 after

vec3 srgbToLinear(vec3 c) {
  return vec3(
    c.r <= 0.04045 ? c.r / 12.92 : pow((c.r + 0.055) / 1.055, 2.4),
    c.g <= 0.04045 ? c.g / 12.92 : pow((c.g + 0.055) / 1.055, 2.4),
    c.b <= 0.04045 ? c.b / 12.92 : pow((c.b + 0.055) / 1.055, 2.4)
  );
}

void main() {
  vec3 curr = srgbToLinear(clamp(texture(u_curr, v_uv).rgb, 0.0, 1.0));
  if (u_frameIndex < 0.5) {
    fragColor = vec4(curr, 1.0);
    return;
  }

  vec3 refC = clamp(texture(u_ref, v_uv).rgb, 0.0, 1.0);
  vec4 acc = texture(u_accum, v_uv);

  float diff = length(curr - refC);
  // Reject moving pixels against the reference frame so blinks/hands stay sharp
  float w = 1.0 - smoothstep(0.035, 0.14, diff);

  float prevWeight = max(acc.a, 1.0);
  float nextWeight = prevWeight + w;
  vec3 blended = (acc.rgb * prevWeight + curr * w) / nextWeight;
  fragColor = vec4(blended, nextWeight);
}
`

// Convert linear accumulation buffer back to sRGB for CAS + Grading
const LINEAR_TO_SRGB_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 fragColor;
uniform sampler2D u_image;

vec3 linearToSrgb(vec3 c) {
  c = clamp(c, 0.0, 1.0);
  return vec3(
    c.r <= 0.0031308 ? c.r * 12.92 : 1.055 * pow(c.r, 1.0 / 2.4) - 0.055,
    c.g <= 0.0031308 ? c.g * 12.92 : 1.055 * pow(c.g, 1.0 / 2.4) - 0.055,
    c.b <= 0.0031308 ? c.b * 12.92 : 1.055 * pow(c.b, 1.0 / 2.4) - 0.055
  );
}

void main() {
  fragColor = vec4(linearToSrgb(texture(u_image, v_uv).rgb), 1.0);
}
`

// Pass 3: Single-pass 3D LUT + Linear-light film grading + organic grain + halation + vignette + split compare
const GRADE_FRAG_SRC = `#version 300 es
precision highp float;
precision highp sampler3D;

in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_image;     // denoised + sharpened image
uniform sampler2D u_raw;       // raw camera frame (for split-compare A/B)
uniform sampler3D u_lut;       // native 3D LUT texture
uniform sampler2D u_stamp;     // optional burn-in date/timecode/camcorder overlay

uniform int u_useLut;
uniform int u_stampEnabled;
uniform float u_lutSize;
uniform float u_lutIntensity;

uniform vec2 u_resolution;
uniform float u_time;
uniform int u_mirror;
uniform float u_zoom; // >= 1.0 digital zoom fallback when lens has no hardware zoom

uniform int u_splitEnabled;
uniform float u_splitPos;

uniform float u_exposure;      // EV stops
uniform float u_contrast;      // -0.5..0.5
uniform float u_shadows;       // -0.25..0.25
uniform float u_highlights;    // -0.5..0.5
uniform float u_saturation;    // -1..1
uniform float u_temperature;   // -1..1
uniform float u_tint;          // -1..1
uniform float u_grain;         // 0..1
uniform float u_grainSize;     // px cell size
uniform float u_halation;      // 0..1
uniform float u_vignette;      // 0..1
uniform int u_vhsEffect;

const vec3 LUMA709 = vec3(0.2126, 0.7152, 0.0722);

vec3 srgbToLinear(vec3 c) {
  return vec3(
    c.r <= 0.04045 ? c.r / 12.92 : pow((c.r + 0.055) / 1.055, 2.4),
    c.g <= 0.04045 ? c.g / 12.92 : pow((c.g + 0.055) / 1.055, 2.4),
    c.b <= 0.04045 ? c.b / 12.92 : pow((c.b + 0.055) / 1.055, 2.4)
  );
}

vec3 linearToSrgb(vec3 c) {
  c = clamp(c, 0.0, 1.0);
  return vec3(
    c.r <= 0.0031308 ? c.r * 12.92 : 1.055 * pow(c.r, 1.0 / 2.4) - 0.055,
    c.g <= 0.0031308 ? c.g * 12.92 : 1.055 * pow(c.g, 1.0 / 2.4) - 0.055,
    c.b <= 0.0031308 ? c.b * 12.92 : 1.055 * pow(c.b, 1.0 / 2.4) - 0.055
  );
}

// Inigo Quilez 2D -> 1D hash (no periodic grid artifacts)
float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.x, p.y, p.x) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  float a = hash12(i);
  float b = hash12(i + vec2(1.0, 0.0));
  float c = hash12(i + vec2(0.0, 1.0));
  float d = hash12(i + vec2(1.0, 1.0));
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

vec3 sampleLut(vec3 rgb) {
  float s = max(u_lutSize, 2.0);
  vec3 coord = clamp(rgb, 0.0, 1.0) * ((s - 1.0) / s) + (0.5 / s);
  return texture(u_lut, coord).rgb;
}

vec3 applyHalation(vec2 uv, vec3 baseColor) {
  vec2 texel = 1.0 / max(u_resolution, vec2(1.0));
  float r = 4.5 + u_halation * 7.5;
  vec3 glow = vec3(0.0);

  vec2 offsets[8] = vec2[8](
    vec2( 1.0,  0.0), vec2(-1.0,  0.0),
    vec2( 0.0,  1.0), vec2( 0.0, -1.0),
    vec2( 0.707,  0.707), vec2(-0.707,  0.707),
    vec2( 0.707, -0.707), vec2(-0.707, -0.707)
  );

  for (int i = 0; i < 8; i++) {
    vec3 s = texture(u_image, clamp(uv + offsets[i] * texel * r, 0.0, 1.0)).rgb;
    float l = dot(s, LUMA709);
    float bright = smoothstep(0.72, 1.0, l);
    glow += s * bright;
  }
  glow /= 8.0;
  // Warm red-orange emulsion bounce typical of remjet-free film
  vec3 tinted = glow * vec3(1.25, 0.48, 0.22);
  return 1.0 - (1.0 - baseColor) * (1.0 - clamp(tinted * u_halation * 0.65, 0.0, 1.0));
}

void main() {
  // Screen-space X decides split before mirroring so divider matches mouse drag cleanly
  if (u_splitEnabled == 1) {
    float px = 1.0 / max(u_resolution.x, 1.0);
    if (abs(v_uv.x - u_splitPos) < px * 0.75) {
      fragColor = vec4(0.92, 0.91, 0.89, 1.0);
      return;
    }
    if (v_uv.x < u_splitPos) {
      vec2 rawUv = u_mirror == 1 ? vec2(1.0 - v_uv.x, v_uv.y) : v_uv;
      rawUv = (rawUv - 0.5) / max(u_zoom, 1.0) + 0.5;
      fragColor = vec4(texture(u_raw, clamp(rawUv, 0.0, 1.0)).rgb, 1.0);
      return;
    }
  }

  vec2 uv = u_mirror == 1 ? vec2(1.0 - v_uv.x, v_uv.y) : v_uv;
  uv = clamp((uv - 0.5) / max(u_zoom, 1.0) + 0.5, 0.0, 1.0);
  vec3 color = texture(u_image, uv).rgb;

  // Optional retro VHS FX (resolution-independent pixel coordinates)
  if (u_vhsEffect == 1) {
    float ab = 2.5 / max(u_resolution.x, 1.0);
    color.r = texture(u_image, clamp(uv + vec2(ab, 0.0), 0.0, 1.0)).r;
    color.b = texture(u_image, clamp(uv - vec2(ab, 0.0), 0.0, 1.0)).b;
    float pxY = uv.y * u_resolution.y;
    color -= sin(pxY * 1.570796) * 0.04;
    float tracking = step(0.985, fract(uv.y * 5.0 + u_time * 0.35));
    color += tracking * 0.08;
  }

  // Halation (subtle highlight bloom before LUT so the film curve shapes it naturally)
  if (u_halation > 0.005) {
    color = applyHalation(uv, color);
  }

  // Native WebGL2 3D LUT with hardware trilinear filtering
  if (u_useLut == 1 && u_lutIntensity > 0.001) {
    vec3 lutColor = sampleLut(color);
    color = mix(color, lutColor, u_lutIntensity);
  }

  // Linear-light tonal grading
  vec3 lin = srgbToLinear(clamp(color, 0.0, 1.0));

  if (abs(u_exposure) > 0.001) {
    lin *= exp2(u_exposure);
  }

  if (abs(u_contrast) > 0.001) {
    float factor = u_contrast > 0.0 ? (1.0 + u_contrast * 1.5) : (1.0 / (1.0 - u_contrast * 1.5));
    lin = max(vec3(0.0), (lin - 0.2140) * factor + 0.2140);
  }

  if (abs(u_shadows) > 0.001 || abs(u_highlights) > 0.001) {
    float lumaTone = clamp(dot(lin, LUMA709), 0.0, 1.0);
    if (abs(u_shadows) > 0.001) {
      float sMask = smoothstep(0.5, 0.0, lumaTone);
      lin += vec3(u_shadows) * sMask;
    }
    if (abs(u_highlights) > 0.001) {
      float hMask = pow(lumaTone, 2.2);
      lin += vec3(u_highlights) * hMask;
    }
    lin = max(lin, vec3(0.0));
  }

  if (abs(u_saturation) > 0.001) {
    float luma = dot(lin, LUMA709);
    lin = max(vec3(0.0), mix(vec3(luma), lin, 1.0 + u_saturation));
  }

  vec3 srgb = linearToSrgb(lin);

  // White balance temperature & tint
  if (abs(u_temperature) > 0.001 || abs(u_tint) > 0.001) {
    srgb.r = clamp(srgb.r + u_temperature * 0.075 + u_tint * 0.03, 0.0, 1.0);
    srgb.g = clamp(srgb.g + u_temperature * 0.015 - u_tint * 0.045, 0.0, 1.0);
    srgb.b = clamp(srgb.b - u_temperature * 0.075 + u_tint * 0.03, 0.0, 1.0);
  }

  // Aspect-corrected vignette
  if (u_vignette > 0.005) {
    vec2 center = v_uv - 0.5;
    float aspect = u_resolution.x / max(u_resolution.y, 1.0);
    center.x *= aspect > 1.0 ? 1.0 : aspect;
    center.y *= aspect > 1.0 ? 1.0 / aspect : 1.0;
    float dist = dot(center, center);
    float vig = 1.0 - smoothstep(0.18, 0.95, dist * (0.9 + u_vignette * 1.1));
    srgb *= mix(1.0, vig, u_vignette * 0.72);
  }

  // Resolution-independent, density-weighted film grain (luma-biased)
  if (u_grain > 0.005) {
    float cell = max(u_grainSize, 0.75);
    vec2 pxCoord = v_uv * u_resolution;
    float seed = floor(u_time * 24.0) * 19.17;
    vec2 gp = (pxCoord + vec2(seed * 7.3, seed * 13.7)) / cell;

    float nR = vnoise(gp + vec2(17.31, 91.07));
    float nG = vnoise(gp + vec2(313.71, 717.13));
    float nB = vnoise(gp + vec2(547.91, 991.37));
    float nLuma = (nR + nG + nB) / 3.0;
    vec3 noise = mix(vec3(nLuma), vec3(nR, nG, nB), 0.22) - 0.5;

    float L = clamp(dot(srgb, LUMA709), 0.0, 1.0);
    float w = sqrt(max(L * (1.0 - L), 0.0)) * 2.0;
    w *= mix(1.2, 0.7, smoothstep(0.5, 0.95, L));
    w = mix(0.28, 1.0, w);

    srgb = clamp(srgb + noise * u_grain * 0.22 * w, 0.0, 1.0);
  }

  // Burn-in stamp / watermark drawn in un-mirrored screen space so it never flips
  if (u_stampEnabled == 1) {
    vec4 st = texture(u_stamp, v_uv);
    srgb = mix(srgb, st.rgb, st.a);
  }

  fragColor = vec4(srgb, 1.0);
}
`

interface ProgramBundle {
  program: WebGLProgram
  vert: WebGLShader
  frag: WebGLShader
  uniforms: Map<string, WebGLUniformLocation | null>
}

interface FboTarget {
  fbo: WebGLFramebuffer
  tex: WebGLTexture
  width: number
  height: number
  isFloat: boolean
}

type VideoFrameCallbackHandle = number
type VideoWithRVFC = HTMLVideoElement & {
  requestVideoFrameCallback?: (cb: () => void) => VideoFrameCallbackHandle
  cancelVideoFrameCallback?: (id: VideoFrameCallbackHandle) => void
}

export class WebGLPipeline {
  private canvas: HTMLCanvasElement
  private gl: WebGL2RenderingContext | null = null
  private contextLost = false
  private floatRenderable = false

  private quadVao: WebGLVertexArrayObject | null = null
  private quadBuf: WebGLBuffer | null = null

  private denoiseProg: ProgramBundle | null = null
  private casProg: ProgramBundle | null = null
  private burstProg: ProgramBundle | null = null
  private linToSrgbProg: ProgramBundle | null = null
  private gradeProg: ProgramBundle | null = null

  private rawTex: WebGLTexture | null = null
  private lutTex: WebGLTexture | null = null
  private stampTex: WebGLTexture | null = null
  private stampEnabled = false
  private digitalZoom = 1
  private recordingTurbo = false
  private rawTexAllocated = false
  private activeLutSize = 2
  private hasActiveLut = false

  private historyFbos: [FboTarget | null, FboTarget | null] = [null, null]
  private historyIdx = 0
  private hasHistory = false

  private casFbo: FboTarget | null = null
  private burstRefFbo: FboTarget | null = null
  private burstAccumFbos: [FboTarget | null, FboTarget | null] = [null, null]
  private burstSrgbFbo: FboTarget | null = null

  private currentWidth = 0
  private currentHeight = 0

  private grade: GradeParams
  private quality: QualityParams
  private splitEnabled = false
  private splitPos = 0.5

  private startTime = performance.now()
  private rafId: number | null = null
  private rvfcId: number | null = null
  private activeVideo: VideoWithRVFC | null = null
  private running = false
  private lastUploadedTime = -1
  private pendingLutEntry: LutEntry | null = null

  private onContextLostBound: (e: Event) => void
  private onContextRestoredBound: () => void
  private fpsSamples: number[] = []
  private lastFrameAt = 0
  private onFpsUpdate?: (fps: number) => void

  constructor(
    canvas: HTMLCanvasElement,
    initialGrade: GradeParams,
    initialQuality: QualityParams,
    onFpsUpdate?: (fps: number) => void
  ) {
    this.canvas = canvas
    this.grade = { ...initialGrade }
    this.quality = { ...initialQuality }
    this.onFpsUpdate = onFpsUpdate

    this.onContextLostBound = (e: Event) => {
      e.preventDefault()
      this.contextLost = true
      this.stopRenderLoop()
    }
    this.onContextRestoredBound = () => {
      this.contextLost = false
      this.initGL()
      if (this.pendingLutEntry) this.setLut(this.pendingLutEntry)
      if (this.activeVideo) this.startRenderLoop(this.activeVideo)
    }

    canvas.addEventListener('webglcontextlost', this.onContextLostBound)
    canvas.addEventListener('webglcontextrestored', this.onContextRestoredBound)
    this.initGL()
  }

  private initGL() {
    const gl = this.canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: false,
    })
    if (!gl) {
      this.gl = null
      return
    }
    this.gl = gl
    this.floatRenderable = Boolean(gl.getExtension('EXT_color_buffer_float'))

    // Fullscreen quad VAO (positions + UVs)
    const data = new Float32Array([
      -1, -1, 0, 0,
       1, -1, 1, 0,
      -1,  1, 0, 1,
       1,  1, 1, 1,
    ])
    this.quadVao = gl.createVertexArray()
    this.quadBuf = gl.createBuffer()
    gl.bindVertexArray(this.quadVao)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuf)
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0)
    gl.enableVertexAttribArray(1)
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8)
    gl.bindVertexArray(null)

    this.denoiseProg = this.createProgram(DENOISE_FRAG_SRC, [
      'u_current', 'u_history', 'u_texel', 'u_strength', 'u_hasHistory',
    ])
    this.casProg = this.createProgram(CAS_FRAG_SRC, [
      'u_image', 'u_texel', 'u_sharpness',
    ])
    this.burstProg = this.createProgram(BURST_FRAG_SRC, [
      'u_curr', 'u_ref', 'u_accum', 'u_frameIndex',
    ])
    this.linToSrgbProg = this.createProgram(LINEAR_TO_SRGB_FRAG_SRC, ['u_image'])
    this.gradeProg = this.createProgram(GRADE_FRAG_SRC, [
      'u_image', 'u_raw', 'u_lut', 'u_stamp', 'u_useLut', 'u_stampEnabled',
      'u_lutSize', 'u_lutIntensity',
      'u_resolution', 'u_time', 'u_mirror', 'u_zoom', 'u_splitEnabled', 'u_splitPos',
      'u_exposure', 'u_contrast', 'u_shadows', 'u_highlights', 'u_saturation',
      'u_temperature', 'u_tint', 'u_grain', 'u_grainSize', 'u_halation',
      'u_vignette', 'u_vhsEffect',
    ])

    // Raw video upload texture
    this.rawTex = gl.createTexture()
    gl.bindTexture(gl.TEXTURE_2D, this.rawTex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)

    // Default identity 2x2x2 3D LUT texture so sampler3D is always valid
    this.lutTex = gl.createTexture()
    gl.bindTexture(gl.TEXTURE_3D, this.lutTex)
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE)
    this.uploadIdentityLut()

    // 1x1 transparent stamp texture placeholder
    this.stampTex = gl.createTexture()
    gl.bindTexture(gl.TEXTURE_2D, this.stampTex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 0]))
    this.stampEnabled = false

    this.hasHistory = false
    this.rawTexAllocated = false
    this.currentWidth = 0
    this.currentHeight = 0
  }

  private uploadIdentityLut() {
    const gl = this.gl
    if (!gl || !this.lutTex) return
    const identity = new Uint8Array([
      0, 0, 0, 255,       255, 0, 0, 255,
      0, 255, 0, 255,     255, 255, 0, 255,
      0, 0, 255, 255,     255, 0, 255, 255,
      0, 255, 255, 255,   255, 255, 255, 255,
    ])
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
    gl.bindTexture(gl.TEXTURE_3D, this.lutTex)
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA8, 2, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, identity)
    this.activeLutSize = 2
    this.hasActiveLut = false
  }

  private createShader(type: number, source: string): WebGLShader | null {
    const gl = this.gl
    if (!gl) return null
    const shader = gl.createShader(type)
    if (!shader) return null
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      console.error('[WebGLPipeline] Shader error:', gl.getShaderInfoLog(shader))
      gl.deleteShader(shader)
      return null
    }
    return shader
  }

  private createProgram(fragSrc: string, uniformNames: string[]): ProgramBundle | null {
    const gl = this.gl
    if (!gl) return null
    const vert = this.createShader(gl.VERTEX_SHADER, VERT_SRC)
    const frag = this.createShader(gl.FRAGMENT_SHADER, fragSrc)
    if (!vert || !frag) {
      if (vert) gl.deleteShader(vert)
      if (frag) gl.deleteShader(frag)
      return null
    }
    const program = gl.createProgram()
    if (!program) return null
    gl.attachShader(program, vert)
    gl.attachShader(program, frag)
    gl.bindAttribLocation(program, 0, 'a_pos')
    gl.bindAttribLocation(program, 1, 'a_uv')
    gl.linkProgram(program)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      console.error('[WebGLPipeline] Link error:', gl.getProgramInfoLog(program))
      gl.deleteProgram(program)
      gl.deleteShader(vert)
      gl.deleteShader(frag)
      return null
    }
    const uniforms = new Map<string, WebGLUniformLocation | null>()
    for (const name of uniformNames) {
      uniforms.set(name, gl.getUniformLocation(program, name))
    }
    return { program, vert, frag, uniforms }
  }

  private createFbo(width: number, height: number, useFloat: boolean): FboTarget | null {
    const gl = this.gl
    if (!gl) return null
    const tex = gl.createTexture()
    const fbo = gl.createFramebuffer()
    if (!tex || !fbo) return null

    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)

    if (useFloat && this.floatRenderable) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, height, 0, gl.RGBA, gl.HALF_FLOAT, null)
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)

    return { fbo, tex, width, height, isFloat: useFloat && this.floatRenderable }
  }

  private deleteFbo(target: FboTarget | null) {
    if (!this.gl || !target) return
    this.gl.deleteFramebuffer(target.fbo)
    this.gl.deleteTexture(target.tex)
  }

  private ensureSize(width: number, height: number) {
    const gl = this.gl
    if (!gl || width <= 0 || height <= 0) return
    if (width === this.currentWidth && height === this.currentHeight) return

    this.currentWidth = width
    this.currentHeight = height
    this.canvas.width = width
    this.canvas.height = height

    // Allocate raw video texture ONCE per resolution so frames use fast texSubImage2D
    if (this.rawTex) {
      gl.bindTexture(gl.TEXTURE_2D, this.rawTex)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
      this.rawTexAllocated = true
    }

    this.deleteFbo(this.historyFbos[0])
    this.deleteFbo(this.historyFbos[1])
    this.deleteFbo(this.casFbo)
    this.deleteFbo(this.burstRefFbo)
    this.deleteFbo(this.burstAccumFbos[0])
    this.deleteFbo(this.burstAccumFbos[1])
    this.deleteFbo(this.burstSrgbFbo)

    this.historyFbos = [this.createFbo(width, height, false), this.createFbo(width, height, false)]
    this.casFbo = this.createFbo(width, height, false)
    this.burstRefFbo = this.createFbo(width, height, true)
    this.burstAccumFbos = [this.createFbo(width, height, true), this.createFbo(width, height, true)]
    this.burstSrgbFbo = this.createFbo(width, height, false)
    this.hasHistory = false
    this.historyIdx = 0
  }

  isSupported(): boolean {
    return this.gl !== null && this.gradeProg !== null && !this.contextLost
  }

  setGrade(next: GradeParams) {
    this.grade = { ...next }
    if (this.activeVideo) {
      this.renderFrame(this.activeVideo, false)
    }
  }

  setQuality(next: QualityParams) {
    const denoiseChanged = Math.abs(next.denoise - this.quality.denoise) > 0.001
    this.quality = { ...next }
    if (denoiseChanged && next.denoise <= 0.001) {
      this.hasHistory = false
    }
    if (this.activeVideo) {
      this.renderFrame(this.activeVideo, false)
    }
  }

  setRecordingMode(recording: boolean, mobileTurbo: boolean) {
    this.recordingTurbo = recording && mobileTurbo
  }

  setDigitalZoom(zoom: number) {
    this.digitalZoom = Math.max(1, Math.min(4, zoom))
    if (this.activeVideo) {
      this.renderFrame(this.activeVideo, false)
    }
  }

  setSplitCompare(enabled: boolean, pos = 0.5) {
    this.splitEnabled = enabled
    this.splitPos = Math.max(0.02, Math.min(0.98, pos))
    if (this.activeVideo) {
      this.renderFrame(this.activeVideo, false)
    }
  }

  /** Uploads a transparent overlay canvas (date / timecode / camcorder) to burn into frames */
  uploadStamp(canvas: HTMLCanvasElement | null, enabled: boolean) {
    this.stampEnabled = enabled && Boolean(canvas)
    const gl = this.gl
    if (!gl || !this.stampTex || !canvas || !enabled) {
      if (this.activeVideo) this.renderFrame(this.activeVideo, false)
      return
    }
    gl.bindTexture(gl.TEXTURE_2D, this.stampTex)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true)
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
    if (this.activeVideo && !this.recordingTurbo) {
      this.renderFrame(this.activeVideo, false)
    }
  }

  setLut(entry: LutEntry | null) {
    this.pendingLutEntry = entry
    if (!this.gl || !this.lutTex) return
    if (!entry) {
      this.hasActiveLut = false
      return
    }
    const rgba = getLutRgbaData(entry)
    if (!rgba) {
      this.hasActiveLut = false
      return
    }
    const gl = this.gl
    // Crucial: UNPACK_FLIP_Y_WEBGL must be false before uploading 3D textures
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
    gl.bindTexture(gl.TEXTURE_3D, this.lutTex)
    gl.texImage3D(
      gl.TEXTURE_3D,
      0,
      gl.RGBA8,
      entry.size,
      entry.size,
      entry.size,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      rgba
    )
    this.activeLutSize = entry.size
    this.hasActiveLut = true
    if (this.activeVideo) {
      this.renderFrame(this.activeVideo, false)
    }
  }

  resetHistory() {
    this.hasHistory = false
  }

  private uploadVideoFrame(video: HTMLVideoElement): boolean {
    const gl = this.gl
    if (!gl || !this.rawTex || video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
      return false
    }
    this.ensureSize(video.videoWidth, video.videoHeight)
    gl.bindTexture(gl.TEXTURE_2D, this.rawTex)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true)
    if (this.rawTexAllocated) {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, video)
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video)
      this.rawTexAllocated = true
    }
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
    return true
  }

  private runPostFromRaw(sourceTex: WebGLTexture, mirror: boolean, allowSplit: boolean) {
    const gl = this.gl
    if (!gl || !this.quadVao || !this.casProg || !this.gradeProg || !this.casFbo) return

    const w = this.currentWidth
    const h = this.currentHeight
    gl.bindVertexArray(this.quadVao)
    gl.viewport(0, 0, w, h)

    // Pass 2: CAS sharpening (skip FBO render completely when sharpness is 0 or mobile recording!)
    let gradeInputTex: WebGLTexture = sourceTex
    if (!this.recordingTurbo && this.quality.sharpness > 0.001) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.casFbo.fbo)
      gl.useProgram(this.casProg.program)
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, sourceTex)
      gl.uniform1i(this.casProg.uniforms.get('u_image')!, 0)
      gl.uniform2f(this.casProg.uniforms.get('u_texel')!, 1 / w, 1 / h)
      gl.uniform1f(this.casProg.uniforms.get('u_sharpness')!, this.quality.sharpness)
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
      gradeInputTex = this.casFbo.tex
    }

    // Pass 3: Grade + 3D LUT -> Screen canvas
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.useProgram(this.gradeProg.program)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, gradeInputTex)
    gl.uniform1i(this.gradeProg.uniforms.get('u_image')!, 0)

    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, this.rawTex)
    gl.uniform1i(this.gradeProg.uniforms.get('u_raw')!, 1)

    gl.activeTexture(gl.TEXTURE2)
    gl.bindTexture(gl.TEXTURE_3D, this.lutTex)
    gl.uniform1i(this.gradeProg.uniforms.get('u_lut')!, 2)

    gl.activeTexture(gl.TEXTURE3)
    gl.bindTexture(gl.TEXTURE_2D, this.stampTex)
    gl.uniform1i(this.gradeProg.uniforms.get('u_stamp')!, 3)

    const g = this.grade
    gl.uniform1i(this.gradeProg.uniforms.get('u_useLut')!, this.hasActiveLut ? 1 : 0)
    gl.uniform1i(this.gradeProg.uniforms.get('u_stampEnabled')!, this.stampEnabled ? 1 : 0)
    gl.uniform1f(this.gradeProg.uniforms.get('u_lutSize')!, this.activeLutSize)
    gl.uniform1f(this.gradeProg.uniforms.get('u_lutIntensity')!, g.lutIntensity)
    gl.uniform2f(this.gradeProg.uniforms.get('u_resolution')!, w, h)
    gl.uniform1f(this.gradeProg.uniforms.get('u_time')!, (performance.now() - this.startTime) / 1000)
    gl.uniform1i(this.gradeProg.uniforms.get('u_mirror')!, mirror ? 1 : 0)
    gl.uniform1f(this.gradeProg.uniforms.get('u_zoom')!, this.digitalZoom)
    gl.uniform1i(this.gradeProg.uniforms.get('u_splitEnabled')!, allowSplit && this.splitEnabled ? 1 : 0)
    gl.uniform1f(this.gradeProg.uniforms.get('u_splitPos')!, this.splitPos)

    gl.uniform1f(this.gradeProg.uniforms.get('u_exposure')!, g.exposure)
    gl.uniform1f(this.gradeProg.uniforms.get('u_contrast')!, g.contrast)
    gl.uniform1f(this.gradeProg.uniforms.get('u_shadows')!, g.shadows)
    gl.uniform1f(this.gradeProg.uniforms.get('u_highlights')!, g.highlights)
    gl.uniform1f(this.gradeProg.uniforms.get('u_saturation')!, g.saturation)
    gl.uniform1f(this.gradeProg.uniforms.get('u_temperature')!, g.temperature)
    gl.uniform1f(this.gradeProg.uniforms.get('u_tint')!, g.tint)
    gl.uniform1f(this.gradeProg.uniforms.get('u_grain')!, g.grain)
    gl.uniform1f(this.gradeProg.uniforms.get('u_grainSize')!, g.grainSize)
    gl.uniform1f(this.gradeProg.uniforms.get('u_halation')!, g.halation)
    gl.uniform1f(this.gradeProg.uniforms.get('u_vignette')!, g.vignette)
    gl.uniform1i(this.gradeProg.uniforms.get('u_vhsEffect')!, g.vhsEffect ? 1 : 0)

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
  }

  renderFrame(video: HTMLVideoElement, forceUpload = false, mirror = this.quality.mirrorPreview, allowSplit = true) {
    const gl = this.gl
    if (!gl || !this.isSupported() || !this.denoiseProg || !this.rawTex) return
    if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return

    const shouldUpload = forceUpload || video.currentTime !== this.lastUploadedTime
    if (shouldUpload) {
      if (!this.uploadVideoFrame(video)) return
      this.lastUploadedTime = video.currentTime
    }

    const w = this.currentWidth
    const h = this.currentHeight
    if (!w || !h) return

    let denoisedTex: WebGLTexture = this.rawTex
    const prevFbo = this.historyFbos[this.historyIdx]
    const nextFbo = this.historyFbos[1 - this.historyIdx]

    if (shouldUpload && !this.recordingTurbo && this.quality.denoise > 0.001 && prevFbo && nextFbo && this.quadVao) {
      gl.bindVertexArray(this.quadVao)
      gl.viewport(0, 0, w, h)
      gl.bindFramebuffer(gl.FRAMEBUFFER, nextFbo.fbo)
      gl.useProgram(this.denoiseProg.program)

      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, this.rawTex)
      gl.uniform1i(this.denoiseProg.uniforms.get('u_current')!, 0)

      gl.activeTexture(gl.TEXTURE1)
      gl.bindTexture(gl.TEXTURE_2D, prevFbo.tex)
      gl.uniform1i(this.denoiseProg.uniforms.get('u_history')!, 1)

      gl.uniform2f(this.denoiseProg.uniforms.get('u_texel')!, 1 / w, 1 / h)
      gl.uniform1f(this.denoiseProg.uniforms.get('u_strength')!, this.quality.denoise)
      gl.uniform1i(this.denoiseProg.uniforms.get('u_hasHistory')!, this.hasHistory ? 1 : 0)

      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

      this.historyIdx = 1 - this.historyIdx
      this.hasHistory = true
      denoisedTex = nextFbo.tex
    } else if (!this.recordingTurbo && this.quality.denoise > 0.001 && this.hasHistory && prevFbo) {
      denoisedTex = prevFbo.tex
    }

    this.runPostFromRaw(denoisedTex, mirror, allowSplit)
    this.trackFps(shouldUpload)
  }

  private trackFps(uploaded: boolean) {
    if (!uploaded || !this.onFpsUpdate) return
    const now = performance.now()
    if (this.lastFrameAt > 0) {
      const dt = now - this.lastFrameAt
      if (dt > 1 && dt < 1000) {
        this.fpsSamples.push(1000 / dt)
        if (this.fpsSamples.length > 20) this.fpsSamples.shift()
        if (this.fpsSamples.length % 10 === 0) {
          const avg = this.fpsSamples.reduce((a, b) => a + b, 0) / this.fpsSamples.length
          this.onFpsUpdate(Math.round(avg))
        }
      }
    }
    this.lastFrameAt = now
  }

  startRenderLoop(video: HTMLVideoElement) {
    this.stopRenderLoop()
    if (!this.isSupported()) return
    this.activeVideo = video as VideoWithRVFC
    this.running = true

    const scheduleNext = () => {
      if (!this.running || !this.activeVideo) return
      if (typeof this.activeVideo.requestVideoFrameCallback === 'function') {
        this.rvfcId = this.activeVideo.requestVideoFrameCallback(() => {
          if (!this.running || !this.activeVideo) return
          this.renderFrame(this.activeVideo)
          scheduleNext()
        })
      } else {
        this.rafId = requestAnimationFrame(() => {
          if (!this.running || !this.activeVideo) return
          this.renderFrame(this.activeVideo)
          scheduleNext()
        })
      }
    }

    // Also render immediately once so UI doesn't wait for next tick
    this.renderFrame(video, true)
    scheduleNext()
  }

  stopRenderLoop() {
    this.running = false
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId)
      this.rafId = null
    }
    if (
      this.rvfcId !== null &&
      this.activeVideo &&
      typeof this.activeVideo.cancelVideoFrameCallback === 'function'
    ) {
      this.activeVideo.cancelVideoFrameCallback(this.rvfcId)
      this.rvfcId = null
    }
  }

  private canvasToBlob(mime: CaptureFormat, quality: number): Promise<Blob | null> {
    return new Promise((resolve) => {
      this.canvas.toBlob((blob) => resolve(blob), mime, mime === 'image/png' ? undefined : quality)
    })
  }

  async captureSingleFrame(
    video: HTMLVideoElement,
    mime: CaptureFormat = this.quality.captureFormat,
    quality: number = this.quality.captureQuality
  ): Promise<{ blob: Blob; width: number; height: number } | null> {
    if (!this.isSupported()) return null
    // Force fresh render right before toBlob (no preserveDrawingBuffer overhead!)
    this.renderFrame(video, true, this.quality.mirrorCapture, false)
    const blob = await this.canvasToBlob(mime, quality)
    if (!blob) return null
    // Restore preview mirror state cleanly for next display frame
    this.renderFrame(video, false, this.quality.mirrorPreview, true)
    return { blob, width: this.currentWidth, height: this.currentHeight }
  }

  private waitNextVideoFrame(video: VideoWithRVFC): Promise<void> {
    return new Promise((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        resolve()
      }
      const timeout = window.setTimeout(done, 120)
      if (typeof video.requestVideoFrameCallback === 'function') {
        video.requestVideoFrameCallback(() => {
          window.clearTimeout(timeout)
          done()
        })
      } else {
        requestAnimationFrame(() => {
          window.clearTimeout(timeout)
          done()
        })
      }
    })
  }

  /**
   * Captures N consecutive frames, stacks them in linear light with motion rejection
   * against frame 0 (dramatically lowering shadow noise), then runs CAS + LUT grade.
   */
  async captureBurstFrame(
    video: HTMLVideoElement,
    frameCount: number,
    mime: CaptureFormat = this.quality.captureFormat,
    quality: number = this.quality.captureQuality
  ): Promise<{ blob: Blob; width: number; height: number; frames: number } | null> {
    const gl = this.gl
    if (
      !gl ||
      !this.isSupported() ||
      !this.burstProg ||
      !this.linToSrgbProg ||
      !this.quadVao ||
      !this.rawTex ||
      !this.burstRefFbo ||
      !this.burstAccumFbos[0] ||
      !this.burstAccumFbos[1] ||
      !this.burstSrgbFbo
    ) {
      const single = await this.captureSingleFrame(video, mime, quality)
      return single ? { ...single, frames: 1 } : null
    }

    const total = Math.max(2, Math.min(12, Math.round(frameCount)))
    const v = video as VideoWithRVFC
    const wasRunning = this.running
    this.stopRenderLoop()

    try {
      let accumIdx = 0
      let captured = 0

      for (let i = 0; i < total; i++) {
        if (i > 0) await this.waitNextVideoFrame(v)
        if (!this.uploadVideoFrame(video)) continue

        const w = this.currentWidth
        const h = this.currentHeight
        gl.bindVertexArray(this.quadVao)
        gl.viewport(0, 0, w, h)

        // Snapshot frame 0 as reference for motion rejection
        if (captured === 0) {
          gl.bindFramebuffer(gl.FRAMEBUFFER, this.burstRefFbo.fbo)
          gl.useProgram(this.burstProg.program)
          gl.activeTexture(gl.TEXTURE0)
          gl.bindTexture(gl.TEXTURE_2D, this.rawTex)
          gl.uniform1i(this.burstProg.uniforms.get('u_curr')!, 0)
          gl.uniform1i(this.burstProg.uniforms.get('u_ref')!, 0)
          gl.uniform1i(this.burstProg.uniforms.get('u_accum')!, 0)
          gl.uniform1f(this.burstProg.uniforms.get('u_frameIndex')!, 0)
          // Note: burstRefFbo stores raw linear frame 0 (ok for ref comparison)
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
        }

        const prevAccum = this.burstAccumFbos[accumIdx]!
        const nextAccum = this.burstAccumFbos[1 - accumIdx]!

        gl.bindFramebuffer(gl.FRAMEBUFFER, nextAccum.fbo)
        gl.useProgram(this.burstProg.program)
        gl.activeTexture(gl.TEXTURE0)
        gl.bindTexture(gl.TEXTURE_2D, this.rawTex)
        gl.uniform1i(this.burstProg.uniforms.get('u_curr')!, 0)

        gl.activeTexture(gl.TEXTURE1)
        gl.bindTexture(gl.TEXTURE_2D, this.burstRefFbo.tex)
        gl.uniform1i(this.burstProg.uniforms.get('u_ref')!, 1)

        gl.activeTexture(gl.TEXTURE2)
        gl.bindTexture(gl.TEXTURE_2D, prevAccum.tex)
        gl.uniform1i(this.burstProg.uniforms.get('u_accum')!, 2)

        gl.uniform1f(this.burstProg.uniforms.get('u_frameIndex')!, captured)
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

        accumIdx = 1 - accumIdx
        captured += 1
      }

      if (captured === 0) return null

      // Convert accumulated linear buffer back to sRGB
      const finalAccum = this.burstAccumFbos[accumIdx]!
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.burstSrgbFbo.fbo)
      gl.useProgram(this.linToSrgbProg.program)
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, finalAccum.tex)
      gl.uniform1i(this.linToSrgbProg.uniforms.get('u_image')!, 0)
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

      // Run CAS + 3D LUT + Film Grade on stacked image without split divider
      this.runPostFromRaw(this.burstSrgbFbo.tex, this.quality.mirrorCapture, false)

      const blob = await this.canvasToBlob(mime, quality)
      if (!blob) return null
      return { blob, width: this.currentWidth, height: this.currentHeight, frames: captured }
    } finally {
      if (wasRunning && this.activeVideo) {
        this.startRenderLoop(this.activeVideo)
      }
    }
  }

  private deleteProgramBundle(bundle: ProgramBundle | null) {
    const gl = this.gl
    if (!gl || !bundle) return
    gl.deleteProgram(bundle.program)
    gl.deleteShader(bundle.vert)
    gl.deleteShader(bundle.frag)
  }

  destroy() {
    this.stopRenderLoop()
    this.canvas.removeEventListener('webglcontextlost', this.onContextLostBound)
    this.canvas.removeEventListener('webglcontextrestored', this.onContextRestoredBound)

    const gl = this.gl
    if (!gl) return
    this.deleteFbo(this.historyFbos[0])
    this.deleteFbo(this.historyFbos[1])
    this.deleteFbo(this.casFbo)
    this.deleteFbo(this.burstRefFbo)
    this.deleteFbo(this.burstAccumFbos[0])
    this.deleteFbo(this.burstAccumFbos[1])
    this.deleteFbo(this.burstSrgbFbo)

    if (this.rawTex) gl.deleteTexture(this.rawTex)
    if (this.lutTex) gl.deleteTexture(this.lutTex)
    if (this.stampTex) gl.deleteTexture(this.stampTex)
    if (this.quadBuf) gl.deleteBuffer(this.quadBuf)
    if (this.quadVao) gl.deleteVertexArray(this.quadVao)

    this.deleteProgramBundle(this.denoiseProg)
    this.deleteProgramBundle(this.casProg)
    this.deleteProgramBundle(this.burstProg)
    this.deleteProgramBundle(this.linToSrgbProg)
    this.deleteProgramBundle(this.gradeProg)

    this.activeVideo = null
    this.gl = null
  }
}
