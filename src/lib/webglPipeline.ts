import { getLutRgbaData } from './lutCatalog'
import type { AssistMode, CaptureFormat, DoubleBlend, GradeParams, LutEntry, QualityParams } from './types'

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
// Textures stay unflipped (top-at-t=0) across all FBO passes to avoid UNPACK_FLIP_Y_WEBGL.
const DENOISE_FRAG_SRC = `#version 300 es
precision mediump float;
in highp vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_current;
uniform sampler2D u_history;
uniform highp vec2 u_texel;
uniform mediump float u_strength; // 0..1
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
precision mediump float;
in highp vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_image;
uniform highp vec2 u_texel;
uniform mediump float u_sharpness; // 0..1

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

// Quarter-res halation highlight extract (runs at 1/16th pixel count of full-res 4K)
const HALATION_EXTRACT_FRAG_SRC = `#version 300 es
precision mediump float;
in highp vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_image;
uniform highp vec2 u_texel;

const vec3 LUMA709 = vec3(0.2126, 0.7152, 0.0722);

void main() {
  // 4-tap box downsample prevents highlight sparkle aliasing
  vec2 d = u_texel;
  vec3 c = texture(u_image, clamp(v_uv + vec2(-d.x, -d.y), 0.0, 1.0)).rgb;
  c += texture(u_image, clamp(v_uv + vec2( d.x, -d.y), 0.0, 1.0)).rgb;
  c += texture(u_image, clamp(v_uv + vec2(-d.x,  d.y), 0.0, 1.0)).rgb;
  c += texture(u_image, clamp(v_uv + vec2( d.x,  d.y), 0.0, 1.0)).rgb;
  c *= 0.25;

  float l = dot(c, LUMA709);
  float bright = smoothstep(0.68, 0.98, l);
  fragColor = vec4(c * bright, 1.0);
}
`

// Separable 5-tap blur at quarter resolution for smooth film emulsion halation
const HALATION_BLUR_FRAG_SRC = `#version 300 es
precision mediump float;
in highp vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_image;
uniform highp vec2 u_dir;

void main() {
  vec3 sum = texture(u_image, v_uv).rgb * 0.2941;
  vec2 o1 = u_dir * 1.3333;
  vec2 o2 = u_dir * 3.1;
  sum += texture(u_image, clamp(v_uv + o1, 0.0, 1.0)).rgb * 0.2588;
  sum += texture(u_image, clamp(v_uv - o1, 0.0, 1.0)).rgb * 0.2588;
  sum += texture(u_image, clamp(v_uv + o2, 0.0, 1.0)).rgb * 0.0941;
  sum += texture(u_image, clamp(v_uv - o2, 0.0, 1.0)).rgb * 0.0941;
  fragColor = vec4(sum, 1.0);
}
`

// Burst accumulation pass: motion-rejected linear-light running average
const BURST_FRAG_SRC = `#version 300 es
precision mediump float;
in highp vec2 v_uv;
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
precision mediump float;
in highp vec2 v_uv;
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

// Simple un-graded raw passthrough blit (top-at-t=0 -> flipped screen UV once at output)
const RAW_BLIT_FRAG_SRC = `#version 300 es
precision mediump float;
in highp vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_image;
uniform int u_mirror;
uniform highp float u_zoom;

void main() {
  highp vec2 screenUv = vec2(v_uv.x, 1.0 - v_uv.y);
  highp vec2 uv = u_mirror == 1 ? vec2(1.0 - v_uv.x, screenUv.y) : screenUv;
  uv = clamp((uv - 0.5) / max(u_zoom, 1.0) + 0.5, 0.0, 1.0);
  fragColor = vec4(texture(u_image, uv).rgb, 1.0);
}
`

// Optical double-exposure linear-light blend (mode -1 copies u_curr into ref FBO)
const DOUBLE_BLEND_FRAG_SRC = `#version 300 es
precision mediump float;
in highp vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_curr;
uniform sampler2D u_ref;
uniform int u_mode; // -1 = copy curr, 0 = screen, 1 = add, 2 = multiply
uniform mediump float u_mix;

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

void main() {
  vec3 curr = clamp(texture(u_curr, v_uv).rgb, 0.0, 1.0);
  if (u_mode < 0) {
    fragColor = vec4(curr, 1.0);
    return;
  }

  vec3 currLin = srgbToLinear(curr);
  vec3 refLin = srgbToLinear(clamp(texture(u_ref, v_uv).rgb, 0.0, 1.0));
  vec3 blended;
  if (u_mode == 1) {
    blended = min(currLin + refLin, vec3(1.0));
  } else if (u_mode == 2) {
    blended = currLin * refLin;
  } else {
    blended = 1.0 - (1.0 - currLin) * (1.0 - refLin);
  }
  fragColor = vec4(linearToSrgb(mix(currLin, blended, clamp(u_mix, 0.0, 1.0))), 1.0);
}
`

// Live ND shutter-drag running average (no motion rejection so water/light trails stay silky)
const ND_ACCUM_FRAG_SRC = `#version 300 es
precision mediump float;
in highp vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_curr;
uniform sampler2D u_accum;
uniform float u_frameCount; // 0 for first frame, 1..N after
uniform int u_useLinear;    // 1 for RGBA16F linear buffer, 0 for RGBA8 sRGB fallback

vec3 srgbToLinear(vec3 c) {
  return vec3(
    c.r <= 0.04045 ? c.r / 12.92 : pow((c.r + 0.055) / 1.055, 2.4),
    c.g <= 0.04045 ? c.g / 12.92 : pow((c.g + 0.055) / 1.055, 2.4),
    c.b <= 0.04045 ? c.b / 12.92 : pow((c.b + 0.055) / 1.055, 2.4)
  );
}

void main() {
  vec3 currRaw = clamp(texture(u_curr, v_uv).rgb, 0.0, 1.0);
  vec3 curr = u_useLinear == 1 ? srgbToLinear(currRaw) : currRaw;
  if (u_frameCount < 0.5) {
    fragColor = vec4(curr, 1.0);
    return;
  }
  vec3 prev = texture(u_accum, v_uv).rgb;
  float nextCount = u_frameCount + 1.0;
  fragColor = vec4((prev * u_frameCount + curr) / nextCount, 1.0);
}
`

// Pass 3: Single-pass pre-LUT linear WB/exposure + 4-tap tetrahedral 3D LUT +
// subtractive CMY film saturation + quarter-res halation + emissive quartz LED burn-in +
// tileable silver-halide dye-cloud grain + gate weave + VHS physics + cinema assists + stamp.
// Flips Y inside UV math once at screen output (zero UNPACK_FLIP_Y_WEBGL!).
const GRADE_FRAG_SRC = `#version 300 es
precision mediump float;
precision highp sampler3D;

in highp vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_image;        // denoised + sharpened image (top-at-t=0)
uniform sampler2D u_raw;          // raw camera frame for split compare (top-at-t=0)
uniform sampler3D u_lut;          // native 3D LUT texture (x=R, y=G, z=B)
uniform sampler2D u_stamp;        // optional burn-in overlay canvas (top-at-t=0)
uniform sampler2D u_halationTex;  // quarter-res blurred highlight buffer (top-at-t=0)
uniform sampler2D u_grainTex;     // seamless periodic 256x256 silver-halide grain texture

uniform int u_useLut;
uniform int u_stampEnabled;
uniform int u_stampEmissive;      // 1 = additive linear burn-in before vignette & grain
uniform highp float u_lutSize;
uniform mediump float u_lutIntensity;
uniform int u_needsPreLinear;
uniform int u_needsPostLinear;

uniform highp vec2 u_resolution;
uniform highp float u_time;
uniform int u_mirror;
uniform highp float u_zoom; // >= 1.0 digital zoom fallback

uniform int u_splitEnabled;
uniform highp float u_splitPos;

uniform mediump float u_exposure;      // EV stops
uniform mediump float u_contrast;      // -0.5..0.5
uniform mediump float u_shadows;       // -0.25..0.25
uniform mediump float u_highlights;    // -0.5..0.5
uniform mediump float u_saturation;    // -1..1
uniform mediump float u_temperature;   // -1..1
uniform mediump float u_tint;          // -1..1
uniform mediump float u_grain;         // 0..1
uniform highp float u_grainSize;       // px cell size
uniform mediump float u_halation;      // 0..1
uniform mediump float u_vignette;      // 0..1
uniform mediump float u_gateWeave;     // 0..1 subtle film gate transport jitter
uniform int u_vhsEffect;
uniform int u_assistMode;              // 0=off, 1=peaking, 2=zebras, 3=falsecolor
uniform highp float u_openP;           // 0..1 preview-only curved glass unwarp opening (1 = flat)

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

// Inigo Quilez 2D -> 1D hash (highp to avoid periodic artifacts at 4K)
highp float hash12(highp vec2 p) {
  highp vec3 p3 = fract(vec3(p.x, p.y, p.x) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

// Exact 4-tap tetrahedral 3D LUT interpolation (sharper skin tones & smoother gradients vs trilinear)
vec3 sampleLutTetrahedral(vec3 rgb) {
  highp float maxIdx = max(u_lutSize - 1.0, 1.0);
  int maxI = int(maxIdx);
  highp vec3 scaled = clamp(rgb, 0.0, 1.0) * maxIdx;
  ivec3 p0 = ivec3(floor(scaled));
  ivec3 p1 = min(p0 + 1, ivec3(maxI));
  vec3 f = vec3(scaled - vec3(p0));

  vec3 c000 = texelFetch(u_lut, p0, 0).rgb;
  vec3 c111 = texelFetch(u_lut, p1, 0).rgb;
  vec3 c1;
  vec3 c2;

  if (f.r > f.g) {
    if (f.g > f.b) {
      c1 = texelFetch(u_lut, ivec3(p1.x, p0.y, p0.z), 0).rgb;
      c2 = texelFetch(u_lut, ivec3(p1.x, p1.y, p0.z), 0).rgb;
      return c000 + f.r * (c1 - c000) + f.g * (c2 - c1) + f.b * (c111 - c2);
    } else if (f.r > f.b) {
      c1 = texelFetch(u_lut, ivec3(p1.x, p0.y, p0.z), 0).rgb;
      c2 = texelFetch(u_lut, ivec3(p1.x, p0.y, p1.z), 0).rgb;
      return c000 + f.r * (c1 - c000) + f.b * (c2 - c1) + f.g * (c111 - c2);
    } else {
      c1 = texelFetch(u_lut, ivec3(p0.x, p0.y, p1.z), 0).rgb;
      c2 = texelFetch(u_lut, ivec3(p1.x, p0.y, p1.z), 0).rgb;
      return c000 + f.b * (c1 - c000) + f.r * (c2 - c1) + f.g * (c111 - c2);
    }
  } else {
    if (f.b > f.g) {
      c1 = texelFetch(u_lut, ivec3(p0.x, p0.y, p1.z), 0).rgb;
      c2 = texelFetch(u_lut, ivec3(p0.x, p1.y, p1.z), 0).rgb;
      return c000 + f.b * (c1 - c000) + f.g * (c2 - c1) + f.r * (c111 - c2);
    } else if (f.b > f.r) {
      c1 = texelFetch(u_lut, ivec3(p0.x, p1.y, p0.z), 0).rgb;
      c2 = texelFetch(u_lut, ivec3(p0.x, p1.y, p1.z), 0).rgb;
      return c000 + f.g * (c1 - c000) + f.b * (c2 - c1) + f.r * (c111 - c2);
    } else {
      c1 = texelFetch(u_lut, ivec3(p1.x, p1.y, p0.z), 0).rgb;
      c2 = texelFetch(u_lut, ivec3(p1.x, p1.y, p1.z), 0).rgb;
      return c000 + f.g * (c1 - c000) + f.r * (c2 - c1) + f.b * (c111 - c2);
    }
  }
}

// Authentic VHS composite signal: sharp Y luma + delayed/smeared YIQ chroma + bottom-3% head switch
vec3 sampleVhsComposite(highp vec2 uv, highp float screenY) {
  highp float invW = 1.0 / max(u_resolution.x, 1.0);
  highp vec2 sampleUv = uv;

  // Bottom-3.2% head-switching wobble
  if (screenY < 0.032) {
    highp float band = 1.0 - screenY / 0.032;
    highp float lineSeed = floor(screenY * u_resolution.y * 0.5) + floor(u_time * 30.0) * 13.7;
    highp float jitter = (hash12(vec2(lineSeed, 7.3)) - 0.5) * 0.022 * band * band;
    sampleUv.x = clamp(sampleUv.x + jitter, 0.0, 1.0);
  }

  vec3 base = texture(u_image, sampleUv).rgb;
  // Preserve full-bandwidth luma Y
  float Y = dot(base, vec3(0.299, 0.587, 0.114));

  // NTSC/VHS low-bandwidth chroma (Y/C delay of ~1.5px + horizontal smear)
  highp float ycDelay = invW * 1.5;
  highp float smear = invW * 3.5;
  vec3 c0 = texture(u_image, clamp(sampleUv + vec2(ycDelay, 0.0), 0.0, 1.0)).rgb;
  vec3 c1 = texture(u_image, clamp(sampleUv + vec2(ycDelay - smear, 0.0), 0.0, 1.0)).rgb;
  vec3 c2 = texture(u_image, clamp(sampleUv + vec2(ycDelay + smear, 0.0), 0.0, 1.0)).rgb;
  vec3 cAvg = c0 * 0.5 + (c1 + c2) * 0.25;

  float I = dot(cAvg, vec3(0.5959, -0.2744, -0.3216));
  float Q = dot(cAvg, vec3(0.2115, -0.5226,  0.3111));

  vec3 outRgb = vec3(
    Y + 0.9563 * I + 0.6210 * Q,
    Y - 0.2721 * I - 0.6474 * Q,
    Y - 1.1070 * I + 1.7046 * Q
  );

  // Subtle head-switch static right on the bottom 1.6% edge only
  if (screenY < 0.016) {
    highp float snowMask = (1.0 - screenY / 0.016) * 0.18;
    highp float snow = hash12(vec2(sampleUv.x * 240.0 + u_time * 91.0, screenY * u_resolution.y)) - 0.5;
    outRgb += snow * snowMask;
  }
  return clamp(outRgb, 0.0, 1.0);
}

// 6-band ARRI-style IRE false color exposure map
vec3 mapFalseColor(float luma) {
  if (luma < 0.07) return vec3(0.42, 0.09, 0.64);   // crushed shadows: purple
  if (luma < 0.20) return vec3(0.09, 0.27, 0.82);   // deep shadows: blue
  if (luma < 0.38) return vec3(0.15, 0.68, 0.28);   // low-mid: green
  if (luma < 0.55) return vec3(0.46, 0.46, 0.47);   // 18% middle gray
  if (luma < 0.92) {
    // Shoulder: warm pink rising to warning yellow near clip
    return mix(vec3(0.96, 0.50, 0.62), vec3(0.98, 0.86, 0.16), smoothstep(0.60, 0.85, luma));
  }
  return vec3(0.96, 0.12, 0.11);                    // clipped highlights: red
}

void main() {
  // Unflipped screen UV: v_uv.y = 1.0 is screen top, maps to texture t = 0.0 (top-at-t=0)
  highp vec2 screenUv = vec2(v_uv.x, 1.0 - v_uv.y);

  // Screen-space X decides split before mirroring so divider matches drag cleanly
  if (u_splitEnabled == 1) {
    highp float px = 1.0 / max(u_resolution.x, 1.0);
    if (abs(v_uv.x - u_splitPos) < px * 0.75) {
      fragColor = vec4(0.92, 0.91, 0.89, 1.0);
      return;
    }
    if (v_uv.x < u_splitPos) {
      highp vec2 rawUv = u_mirror == 1 ? vec2(1.0 - v_uv.x, screenUv.y) : screenUv;
      rawUv = (rawUv - 0.5) / max(u_zoom, 1.0) + 0.5;
      fragColor = vec4(texture(u_raw, clamp(rawUv, 0.0, 1.0)).rgb, 1.0);
      return;
    }
  }

  highp vec2 uv = u_mirror == 1 ? vec2(1.0 - v_uv.x, screenUv.y) : screenUv;
  uv = clamp((uv - 0.5) / max(u_zoom, 1.0) + 0.5, 0.0, 1.0);

  // Analog film gate transport weave (sub-pixel to ~2px micro-jitter at 24fps cadence)
  if (u_gateWeave > 0.001) {
    highp float wf = floor(u_time * 24.0);
    highp float jx = (hash12(vec2(wf * 1.13, 3.71)) - 0.5) * 1.6 + sin(wf * 0.43) * 0.55;
    highp float jy = (hash12(vec2(wf * 1.79, 9.17)) - 0.5) * 1.8 + cos(wf * 0.31) * 0.65;
    highp vec2 jitterPx = vec2(jx, jy) * (u_gateWeave * 2.0);
    highp float padScale = 1.0 + (u_gateWeave * 4.5) / max(min(u_resolution.x, u_resolution.y), 1.0);
    uv = clamp((uv - 0.5) / padScale + 0.5 + jitterPx / max(u_resolution, vec2(1.0)), 0.0, 1.0);
  }

  vec3 color = u_vhsEffect == 1 ? sampleVhsComposite(uv, v_uv.y) : texture(u_image, uv).rgb;

  // Quarter-res pre-blurred halation (single texture fetch at full output res!)
  if (u_halation > 0.005) {
    vec3 glow = texture(u_halationTex, uv).rgb;
    // Warm red-orange emulsion bounce typical of remjet-free cinema stock
    vec3 tinted = glow * vec3(1.25, 0.45, 0.18);
    color = 1.0 - (1.0 - color) * (1.0 - clamp(tinted * u_halation * 0.72, 0.0, 1.0));
  }

  // Physical pre-LUT order: linear exposure + linear RGB-gain WB/tint BEFORE the 3D LUT
  if (u_needsPreLinear == 1) {
    vec3 linPre = srgbToLinear(clamp(color, 0.0, 1.0));
    if (abs(u_exposure) > 0.001) {
      linPre *= exp2(u_exposure);
    }
    if (abs(u_temperature) > 0.001 || abs(u_tint) > 0.001) {
      vec3 wbGain = vec3(
        1.0 + u_temperature * 0.28 + u_tint * 0.10,
        1.0 - u_tint * 0.18,
        1.0 - u_temperature * 0.28 + u_tint * 0.10
      );
      wbGain = max(wbGain, vec3(0.2));
      float wbNorm = 1.0 / max(dot(wbGain, LUMA709), 0.1);
      linPre *= wbGain * wbNorm;
    }
    color = linearToSrgb(linPre);
  }

  // Exact 4-tap tetrahedral 3D LUT lookup with clamped blend intensity
  if (u_useLut == 1 && u_lutIntensity > 0.001) {
    vec3 lutColor = sampleLutTetrahedral(color);
    float lutAmt = clamp(u_lutIntensity, 0.0, 1.5);
    color = clamp(mix(color, lutColor, lutAmt), 0.0, 1.0);
  }

  // Post-LUT tonal grading + subtractive CMY film-density saturation (skip pow() when neutral)
  vec3 srgb = color;
  if (u_needsPostLinear == 1) {
    vec3 lin = srgbToLinear(clamp(color, 0.0, 1.0));

    if (abs(u_contrast) > 0.001) {
      float factor = u_contrast > 0.0 ? (1.0 + u_contrast * 1.5) : (1.0 / (1.0 - u_contrast * 1.5));
      lin = max(vec3(0.0), (lin - 0.18) * factor + 0.18);
    }

    if (abs(u_shadows) > 0.001 || abs(u_highlights) > 0.001) {
      float lumaTone = clamp(dot(lin, LUMA709), 0.0, 1.0);
      if (abs(u_shadows) > 0.001) {
        float sMask = smoothstep(0.5, 0.0, lumaTone);
        lin += vec3(u_shadows) * sMask;
      }
      if (abs(u_highlights) > 0.001) {
        float hMask = lumaTone * lumaTone;
        lin += vec3(u_highlights) * hMask;
      }
      lin = max(lin, vec3(0.0));
    }

    if (abs(u_saturation) > 0.001) {
      float luma = dot(lin, LUMA709);
      if (u_saturation > 0.0) {
        // Subtractive CMY film-density saturation: richer dyes deepen slightly instead of clipping neon
        float maxC = max(lin.r, max(lin.g, lin.b));
        float minC = min(lin.r, min(lin.g, lin.b));
        float chroma = max(maxC - minC, 0.0);
        vec3 sat = max(vec3(0.0), mix(vec3(luma), lin, 1.0 + u_saturation * 1.15));
        float density = max(1.0 - u_saturation * chroma * 0.28, 0.65);
        lin = max(vec3(0.0), sat * density);
      } else {
        lin = max(vec3(0.0), mix(vec3(luma), lin, 1.0 + u_saturation));
      }
    }

    srgb = linearToSrgb(lin);
  }

  // Emissive quartz LED stamp: composite additively in linear light BEFORE vignette & grain
  // so pressure-plate LED exposure blooms naturally over highlights and receives real grain.
  if (u_stampEnabled == 1 && u_stampEmissive == 1) {
    vec4 st = texture(u_stamp, screenUv);
    if (st.a > 0.002) {
      vec3 baseLin = srgbToLinear(clamp(srgb, 0.0, 1.0));
      vec3 ledLin = srgbToLinear(clamp(st.rgb, 0.0, 1.0)) * (st.a * 1.15);
      srgb = linearToSrgb(clamp(baseLin + ledLin, 0.0, 1.0));
    }
  }

  // Aspect-corrected vignette
  if (u_vignette > 0.005) {
    highp vec2 center = v_uv - 0.5;
    highp float aspect = u_resolution.x / max(u_resolution.y, 1.0);
    center.x *= aspect > 1.0 ? 1.0 : aspect;
    center.y *= aspect > 1.0 ? 1.0 / aspect : 1.0;
    float dist = dot(center, center);
    float vig = 1.0 - smoothstep(0.18, 0.95, dist * (0.9 + u_vignette * 1.1));
    srgb *= mix(1.0, vig, u_vignette * 0.72);
  }

  // Fast 2-tap tileable silver-halide dye-cloud grain (H&D density-weighted luminance curve)
  if (u_grain > 0.005) {
    highp float cell = max(u_grainSize, 0.75);
    highp float invTile = 1.0 / 256.0;
    highp float frameIdx = floor(u_time * 24.0);
    // Golden-ratio quasi-random offsets break any cyclic pattern across 4K frames
    highp vec2 off1 = fract(vec2(frameIdx * 0.75487766, frameIdx * 0.56984029));
    highp vec2 off2 = fract(vec2(frameIdx * 0.38196601, frameIdx * 0.61803399) + vec2(0.37, 0.73));
    highp vec2 uv1 = (v_uv * u_resolution) / cell * invTile + off1;
    highp vec2 uv2 = (v_uv * u_resolution) / (cell * 1.37) * invTile + off2;

    vec3 g1 = texture(u_grainTex, uv1).rgb - 0.5;
    vec3 g2 = texture(u_grainTex, uv2).rgb - 0.5;
    vec3 gMix = (g1 + g2 * 0.65) * 0.84;
    float nLuma = dot(gMix, vec3(0.333333));
    vec3 noise = mix(vec3(nLuma), gMix, 0.24);

    // H&D curve: peaks in lower-midtones, tapers softly in deep blacks & bright highlights
    float L = clamp(dot(srgb, LUMA709), 0.0, 1.0);
    float midBell = 4.0 * L * (1.0 - L);
    float hdBias = mix(1.22, 0.62, smoothstep(0.32, 0.92, L));
    float shadowTaper = smoothstep(0.0, 0.14, L);
    float w = mix(0.22, 1.0, midBell * hdBias * mix(0.55, 1.0, shadowTaper));

    srgb = clamp(srgb + noise * u_grain * 0.30 * w, 0.0, 1.0);
  }

  // Non-emissive alpha overlay stamp (VHS / MiniDV / timecode / filmframe / cine)
  if (u_stampEnabled == 1 && u_stampEmissive == 0) {
    vec4 st = texture(u_stamp, screenUv);
    srgb = mix(srgb, st.rgb, st.a);
  }

  // Preview-only cinema monitoring assists (always forced to 0 on capture & recording)
  if (u_assistMode == 1) {
    // Focus peaking: 4-tap luma gradient edge trace in crisp signal red/white ink
    highp vec2 tx = 1.0 / max(u_resolution, vec2(1.0));
    float lC = dot(texture(u_image, uv).rgb, LUMA709);
    float lL = dot(texture(u_image, clamp(uv - vec2(tx.x, 0.0), 0.0, 1.0)).rgb, LUMA709);
    float lR = dot(texture(u_image, clamp(uv + vec2(tx.x, 0.0), 0.0, 1.0)).rgb, LUMA709);
    float lU = dot(texture(u_image, clamp(uv - vec2(0.0, tx.y), 0.0, 1.0)).rgb, LUMA709);
    float lD = dot(texture(u_image, clamp(uv + vec2(0.0, tx.y), 0.0, 1.0)).rgb, LUMA709);
    float edge = length(vec2(lR - lL, lD - lU));
    if (edge > 0.11) {
      float peak = smoothstep(0.11, 0.30, edge);
      vec3 ink = mix(vec3(1.0, 0.22, 0.18), vec3(1.0, 1.0, 1.0), smoothstep(0.32, 0.55, edge));
      srgb = mix(srgb * 0.65, ink, peak);
    } else {
      srgb *= mix(0.88, 1.0, lC);
    }
  } else if (u_assistMode == 2) {
    // Zebras: animated diagonal stripes at >= 0.95 (subtle) and >= 0.99 (strong)
    float luma = dot(srgb, LUMA709);
    if (luma >= 0.95) {
      highp float stripe = mod(gl_FragCoord.x + gl_FragCoord.y + u_time * 36.0, 14.0);
      if (stripe < 5.0) {
        if (luma >= 0.99) {
          srgb = mix(srgb, vec3(1.0, 0.16, 0.14), 0.80);
        } else {
          srgb = mix(vec3(0.12), vec3(1.0, 0.98, 0.92), 0.62);
        }
      }
    }
  } else if (u_assistMode == 3) {
    // 6-band ARRI-style IRE false color
    srgb = mapFalseColor(dot(srgb, LUMA709));
  }

  // Preview-only curved glass barrel unwarp + radial dispersion opening (0 cost when u_openP >= 0.999)
  if (u_openP < 0.999) {
    highp float w = 1.0 - clamp(u_openP, 0.0, 1.0);
    highp float aspect = max(u_resolution.x, 1.0) / max(u_resolution.y, 1.0);
    highp float zoom = mix(1.0, 0.72, w);

    // Brown-Conrady radial barrel curvature across R / G / B planes (real lens dispersion)
    highp vec2 p0 = (screenUv - 0.5) * 2.0;
    p0.x *= aspect;
    highp float r2 = dot(p0, p0);

    highp float fR = (1.0 + (0.44 * w) * r2 + (0.14 * w) * r2 * r2) * zoom;
    highp float fG = (1.0 + (0.36 * w) * r2 + (0.10 * w) * r2 * r2) * zoom;
    highp float fB = (1.0 + (0.27 * w) * r2 + (0.06 * w) * r2 * r2) * zoom;

    highp vec2 uvR = vec2((p0.x * fR) / aspect, p0.y * fR) * 0.5 + 0.5;
    highp vec2 uvG = vec2((p0.x * fG) / aspect, p0.y * fG) * 0.5 + 0.5;
    highp vec2 uvB = vec2((p0.x * fB) / aspect, p0.y * fB) * 0.5 + 0.5;

    if (u_mirror == 1) {
      uvR.x = 1.0 - uvR.x;
      uvG.x = 1.0 - uvG.x;
      uvB.x = 1.0 - uvB.x;
    }

    float edgeMask =
      smoothstep(-0.02, 0.04, uvG.x) *
      smoothstep(1.02, 0.96, uvG.x) *
      smoothstep(-0.02, 0.04, uvG.y) *
      smoothstep(1.02, 0.96, uvG.y);

    vec3 glassCol;
    glassCol.r = texture(u_image, clamp(uvR, 0.001, 0.999)).r;
    glassCol.g = texture(u_image, clamp(uvG, 0.001, 0.999)).g;
    glassCol.b = texture(u_image, clamp(uvB, 0.001, 0.999)).b;

    // Subtle curved front-element specular reflection sweep
    highp vec2 ps = (screenUv - 0.5) * 2.0;
    float spec = exp(-pow((ps.x * 0.7 + ps.y * 0.35) + (1.0 - w) * 1.4 - 0.35, 2.0) * 18.0);
    glassCol += vec3(0.84, 0.90, 0.98) * spec * w * 0.18;

    float gVig = mix(1.0, 1.0 - dot(ps, ps) * 0.38, w);
    glassCol *= gVig * mix(1.0, 0.80, w);
    glassCol = mix(vec3(0.02, 0.02, 0.024), glassCol, mix(1.0, edgeMask, clamp(w * 1.3, 0.0, 1.0)));

    // Blend seamlessly into final graded/LUT/stamped frame as glass settles flat
    srgb = clamp(mix(glassCol, srgb, smoothstep(0.58, 1.0, clamp(u_openP, 0.0, 1.0))), 0.0, 1.0);
  }

  fragColor = vec4(srgb, 1.0);
}
`

interface ShaderBase {
  program: WebGLProgram
  vert: WebGLShader
  frag: WebGLShader
}

interface DenoiseBundle extends ShaderBase {
  uCurrent: WebGLUniformLocation | null
  uHistory: WebGLUniformLocation | null
  uTexel: WebGLUniformLocation | null
  uStrength: WebGLUniformLocation | null
  uHasHistory: WebGLUniformLocation | null
}

interface CasBundle extends ShaderBase {
  uImage: WebGLUniformLocation | null
  uTexel: WebGLUniformLocation | null
  uSharpness: WebGLUniformLocation | null
}

interface HalationExtractBundle extends ShaderBase {
  uImage: WebGLUniformLocation | null
  uTexel: WebGLUniformLocation | null
}

interface HalationBlurBundle extends ShaderBase {
  uImage: WebGLUniformLocation | null
  uDir: WebGLUniformLocation | null
}

interface BurstBundle extends ShaderBase {
  uCurr: WebGLUniformLocation | null
  uRef: WebGLUniformLocation | null
  uAccum: WebGLUniformLocation | null
  uFrameIndex: WebGLUniformLocation | null
}

interface LinToSrgbBundle extends ShaderBase {
  uImage: WebGLUniformLocation | null
}

interface RawBlitBundle extends ShaderBase {
  uImage: WebGLUniformLocation | null
  uMirror: WebGLUniformLocation | null
  uZoom: WebGLUniformLocation | null
}

interface DoubleBlendBundle extends ShaderBase {
  uCurr: WebGLUniformLocation | null
  uRef: WebGLUniformLocation | null
  uMode: WebGLUniformLocation | null
  uMix: WebGLUniformLocation | null
}

interface NdAccumBundle extends ShaderBase {
  uCurr: WebGLUniformLocation | null
  uAccum: WebGLUniformLocation | null
  uFrameCount: WebGLUniformLocation | null
  uUseLinear: WebGLUniformLocation | null
}

interface GradeBundle extends ShaderBase {
  uImage: WebGLUniformLocation | null
  uRaw: WebGLUniformLocation | null
  uLut: WebGLUniformLocation | null
  uStamp: WebGLUniformLocation | null
  uHalationTex: WebGLUniformLocation | null
  uGrainTex: WebGLUniformLocation | null
  uUseLut: WebGLUniformLocation | null
  uStampEnabled: WebGLUniformLocation | null
  uStampEmissive: WebGLUniformLocation | null
  uLutSize: WebGLUniformLocation | null
  uLutIntensity: WebGLUniformLocation | null
  uNeedsPreLinear: WebGLUniformLocation | null
  uNeedsPostLinear: WebGLUniformLocation | null
  uResolution: WebGLUniformLocation | null
  uTime: WebGLUniformLocation | null
  uMirror: WebGLUniformLocation | null
  uZoom: WebGLUniformLocation | null
  uSplitEnabled: WebGLUniformLocation | null
  uSplitPos: WebGLUniformLocation | null
  uExposure: WebGLUniformLocation | null
  uContrast: WebGLUniformLocation | null
  uShadows: WebGLUniformLocation | null
  uHighlights: WebGLUniformLocation | null
  uSaturation: WebGLUniformLocation | null
  uTemperature: WebGLUniformLocation | null
  uTint: WebGLUniformLocation | null
  uGrain: WebGLUniformLocation | null
  uGrainSize: WebGLUniformLocation | null
  uHalation: WebGLUniformLocation | null
  uVignette: WebGLUniformLocation | null
  uGateWeave: WebGLUniformLocation | null
  uVhsEffect: WebGLUniformLocation | null
  uAssistMode: WebGLUniformLocation | null
  uOpenP: WebGLUniformLocation | null
}

interface FboTarget {
  fbo: WebGLFramebuffer
  tex: WebGLTexture
  width: number
  height: number
  isFloat: boolean
}

interface CachedGradeUniforms {
  useLut: number
  stampEnabled: number
  stampEmissive: number
  lutSize: number
  lutIntensity: number
  needsPreLinear: number
  needsPostLinear: number
  resW: number
  resH: number
  mirror: number
  zoom: number
  splitEnabled: number
  splitPos: number
  exposure: number
  contrast: number
  shadows: number
  highlights: number
  saturation: number
  temperature: number
  tint: number
  grain: number
  grainSize: number
  halation: number
  vignette: number
  gateWeave: number
  vhsEffect: number
  assistMode: number
  openP: number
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

  private denoiseProg: DenoiseBundle | null = null
  private casProg: CasBundle | null = null
  private halationExtractProg: HalationExtractBundle | null = null
  private halationBlurProg: HalationBlurBundle | null = null
  private burstProg: BurstBundle | null = null
  private linToSrgbProg: LinToSrgbBundle | null = null
  private rawBlitProg: RawBlitBundle | null = null
  private doubleBlendProg: DoubleBlendBundle | null = null
  private ndAccumProg: NdAccumBundle | null = null
  private gradeProg: GradeBundle | null = null

  private rawTex: WebGLTexture | null = null
  private lutTex: WebGLTexture | null = null
  private stampTex: WebGLTexture | null = null
  private grainTex: WebGLTexture | null = null
  private stampWidth = 0
  private stampHeight = 0
  private stampEnabled = false
  private stampEmissive = false
  private assistMode: AssistMode = 'off'
  private digitalZoom = 1
  private isRecording = false
  private recordingTurbo = false
  private rawTexAllocated = false
  private activeLutSize = 2
  private hasActiveLut = false

  // Lazily allocated FBOs (idle 4K VRAM stays minimal!)
  private historyFbos: [FboTarget | null, FboTarget | null] = [null, null]
  private historyIdx = 0
  private hasHistory = false
  private casFbo: FboTarget | null = null
  private halationFboA: FboTarget | null = null
  private halationFboB: FboTarget | null = null

  // Optical double-exposure state (lazy FBOs, 0 idle VRAM)
  private doubleActive = false
  private doubleBlend: DoubleBlend = 'screen'
  private doubleMix = 0.5
  private doubleRefFbo: FboTarget | null = null
  private doubleOutFbo: FboTarget | null = null

  // Live ND shutter-drag accumulator state (lazy FBOs, 0 idle VRAM)
  private ndActive = false
  private ndFrameCount = 0
  private ndAccumIdx = 0
  private ndAccumFbos: [FboTarget | null, FboTarget | null] = [null, null]
  private ndSrgbFbo: FboTarget | null = null

  // Cached uniform state to skip redundant gl.uniform* calls
  private gradeCache: CachedGradeUniforms | null = null
  private casCache: { w: number; h: number; sharpness: number } | null = null
  private denoiseCache: { w: number; h: number; strength: number; hasHistory: number } | null = null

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

  // Preview-only anamorphic opening state (always 1.0 on capture/record & reduced motion)
  private openActive = false
  private openStartMs = -1
  private openDurationMs = 960
  private openProgress = 1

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

    // Fullscreen quad VAO (positions + standard bottom-left UVs)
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

    const dBase = this.createProgramBase(DENOISE_FRAG_SRC)
    this.denoiseProg = dBase
      ? {
          ...dBase,
          uCurrent: gl.getUniformLocation(dBase.program, 'u_current'),
          uHistory: gl.getUniformLocation(dBase.program, 'u_history'),
          uTexel: gl.getUniformLocation(dBase.program, 'u_texel'),
          uStrength: gl.getUniformLocation(dBase.program, 'u_strength'),
          uHasHistory: gl.getUniformLocation(dBase.program, 'u_hasHistory'),
        }
      : null
    if (this.denoiseProg) {
      gl.useProgram(this.denoiseProg.program)
      gl.uniform1i(this.denoiseProg.uCurrent, 0)
      gl.uniform1i(this.denoiseProg.uHistory, 1)
    }

    const cBase = this.createProgramBase(CAS_FRAG_SRC)
    this.casProg = cBase
      ? {
          ...cBase,
          uImage: gl.getUniformLocation(cBase.program, 'u_image'),
          uTexel: gl.getUniformLocation(cBase.program, 'u_texel'),
          uSharpness: gl.getUniformLocation(cBase.program, 'u_sharpness'),
        }
      : null
    if (this.casProg) {
      gl.useProgram(this.casProg.program)
      gl.uniform1i(this.casProg.uImage, 0)
    }

    const heBase = this.createProgramBase(HALATION_EXTRACT_FRAG_SRC)
    this.halationExtractProg = heBase
      ? {
          ...heBase,
          uImage: gl.getUniformLocation(heBase.program, 'u_image'),
          uTexel: gl.getUniformLocation(heBase.program, 'u_texel'),
        }
      : null
    if (this.halationExtractProg) {
      gl.useProgram(this.halationExtractProg.program)
      gl.uniform1i(this.halationExtractProg.uImage, 0)
    }

    const hbBase = this.createProgramBase(HALATION_BLUR_FRAG_SRC)
    this.halationBlurProg = hbBase
      ? {
          ...hbBase,
          uImage: gl.getUniformLocation(hbBase.program, 'u_image'),
          uDir: gl.getUniformLocation(hbBase.program, 'u_dir'),
        }
      : null
    if (this.halationBlurProg) {
      gl.useProgram(this.halationBlurProg.program)
      gl.uniform1i(this.halationBlurProg.uImage, 0)
    }

    const bBase = this.createProgramBase(BURST_FRAG_SRC)
    this.burstProg = bBase
      ? {
          ...bBase,
          uCurr: gl.getUniformLocation(bBase.program, 'u_curr'),
          uRef: gl.getUniformLocation(bBase.program, 'u_ref'),
          uAccum: gl.getUniformLocation(bBase.program, 'u_accum'),
          uFrameIndex: gl.getUniformLocation(bBase.program, 'u_frameIndex'),
        }
      : null
    if (this.burstProg) {
      gl.useProgram(this.burstProg.program)
      gl.uniform1i(this.burstProg.uCurr, 0)
      gl.uniform1i(this.burstProg.uRef, 1)
      gl.uniform1i(this.burstProg.uAccum, 2)
    }

    const lBase = this.createProgramBase(LINEAR_TO_SRGB_FRAG_SRC)
    this.linToSrgbProg = lBase
      ? {
          ...lBase,
          uImage: gl.getUniformLocation(lBase.program, 'u_image'),
        }
      : null
    if (this.linToSrgbProg) {
      gl.useProgram(this.linToSrgbProg.program)
      gl.uniform1i(this.linToSrgbProg.uImage, 0)
    }

    const rBase = this.createProgramBase(RAW_BLIT_FRAG_SRC)
    this.rawBlitProg = rBase
      ? {
          ...rBase,
          uImage: gl.getUniformLocation(rBase.program, 'u_image'),
          uMirror: gl.getUniformLocation(rBase.program, 'u_mirror'),
          uZoom: gl.getUniformLocation(rBase.program, 'u_zoom'),
        }
      : null
    if (this.rawBlitProg) {
      gl.useProgram(this.rawBlitProg.program)
      gl.uniform1i(this.rawBlitProg.uImage, 0)
    }

    const dbBase = this.createProgramBase(DOUBLE_BLEND_FRAG_SRC)
    this.doubleBlendProg = dbBase
      ? {
          ...dbBase,
          uCurr: gl.getUniformLocation(dbBase.program, 'u_curr'),
          uRef: gl.getUniformLocation(dbBase.program, 'u_ref'),
          uMode: gl.getUniformLocation(dbBase.program, 'u_mode'),
          uMix: gl.getUniformLocation(dbBase.program, 'u_mix'),
        }
      : null
    if (this.doubleBlendProg) {
      gl.useProgram(this.doubleBlendProg.program)
      gl.uniform1i(this.doubleBlendProg.uCurr, 0)
      gl.uniform1i(this.doubleBlendProg.uRef, 1)
    }

    const ndBase = this.createProgramBase(ND_ACCUM_FRAG_SRC)
    this.ndAccumProg = ndBase
      ? {
          ...ndBase,
          uCurr: gl.getUniformLocation(ndBase.program, 'u_curr'),
          uAccum: gl.getUniformLocation(ndBase.program, 'u_accum'),
          uFrameCount: gl.getUniformLocation(ndBase.program, 'u_frameCount'),
          uUseLinear: gl.getUniformLocation(ndBase.program, 'u_useLinear'),
        }
      : null
    if (this.ndAccumProg) {
      gl.useProgram(this.ndAccumProg.program)
      gl.uniform1i(this.ndAccumProg.uCurr, 0)
      gl.uniform1i(this.ndAccumProg.uAccum, 1)
    }

    const gBase = this.createProgramBase(GRADE_FRAG_SRC)
    this.gradeProg = gBase
      ? {
          ...gBase,
          uImage: gl.getUniformLocation(gBase.program, 'u_image'),
          uRaw: gl.getUniformLocation(gBase.program, 'u_raw'),
          uLut: gl.getUniformLocation(gBase.program, 'u_lut'),
          uStamp: gl.getUniformLocation(gBase.program, 'u_stamp'),
          uHalationTex: gl.getUniformLocation(gBase.program, 'u_halationTex'),
          uGrainTex: gl.getUniformLocation(gBase.program, 'u_grainTex'),
          uUseLut: gl.getUniformLocation(gBase.program, 'u_useLut'),
          uStampEnabled: gl.getUniformLocation(gBase.program, 'u_stampEnabled'),
          uStampEmissive: gl.getUniformLocation(gBase.program, 'u_stampEmissive'),
          uLutSize: gl.getUniformLocation(gBase.program, 'u_lutSize'),
          uLutIntensity: gl.getUniformLocation(gBase.program, 'u_lutIntensity'),
          uNeedsPreLinear: gl.getUniformLocation(gBase.program, 'u_needsPreLinear'),
          uNeedsPostLinear: gl.getUniformLocation(gBase.program, 'u_needsPostLinear'),
          uResolution: gl.getUniformLocation(gBase.program, 'u_resolution'),
          uTime: gl.getUniformLocation(gBase.program, 'u_time'),
          uMirror: gl.getUniformLocation(gBase.program, 'u_mirror'),
          uZoom: gl.getUniformLocation(gBase.program, 'u_zoom'),
          uSplitEnabled: gl.getUniformLocation(gBase.program, 'u_splitEnabled'),
          uSplitPos: gl.getUniformLocation(gBase.program, 'u_splitPos'),
          uExposure: gl.getUniformLocation(gBase.program, 'u_exposure'),
          uContrast: gl.getUniformLocation(gBase.program, 'u_contrast'),
          uShadows: gl.getUniformLocation(gBase.program, 'u_shadows'),
          uHighlights: gl.getUniformLocation(gBase.program, 'u_highlights'),
          uSaturation: gl.getUniformLocation(gBase.program, 'u_saturation'),
          uTemperature: gl.getUniformLocation(gBase.program, 'u_temperature'),
          uTint: gl.getUniformLocation(gBase.program, 'u_tint'),
          uGrain: gl.getUniformLocation(gBase.program, 'u_grain'),
          uGrainSize: gl.getUniformLocation(gBase.program, 'u_grainSize'),
          uHalation: gl.getUniformLocation(gBase.program, 'u_halation'),
          uVignette: gl.getUniformLocation(gBase.program, 'u_vignette'),
          uGateWeave: gl.getUniformLocation(gBase.program, 'u_gateWeave'),
          uVhsEffect: gl.getUniformLocation(gBase.program, 'u_vhsEffect'),
          uAssistMode: gl.getUniformLocation(gBase.program, 'u_assistMode'),
          uOpenP: gl.getUniformLocation(gBase.program, 'u_openP'),
        }
      : null
    if (this.gradeProg) {
      gl.useProgram(this.gradeProg.program)
      gl.uniform1i(this.gradeProg.uImage, 0)
      gl.uniform1i(this.gradeProg.uRaw, 1)
      gl.uniform1i(this.gradeProg.uLut, 2)
      gl.uniform1i(this.gradeProg.uStamp, 3)
      gl.uniform1i(this.gradeProg.uHalationTex, 4)
      gl.uniform1i(this.gradeProg.uGrainTex, 5)
    }

    // Raw video upload texture
    this.rawTex = gl.createTexture()
    gl.bindTexture(gl.TEXTURE_2D, this.rawTex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)

    // Native 3D LUT texture (NEAREST because shader performs exact 4-tap tetrahedral texelFetch)
    this.lutTex = gl.createTexture()
    gl.bindTexture(gl.TEXTURE_3D, this.lutTex)
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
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
    this.stampWidth = 1
    this.stampHeight = 1
    this.stampEnabled = false

    // Pre-baked seamless 256x256 tileable silver-halide dye-cloud grain texture (256 KB VRAM)
    this.grainTex = this.createGrainTexture(gl)

    // Keep UNPACK_FLIP_Y_WEBGL permanently false for fast Android ANGLE/Vulkan video upload
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)

    this.hasHistory = false
    this.rawTexAllocated = false
    this.currentWidth = 0
    this.currentHeight = 0
    this.gradeCache = null
    this.casCache = null
    this.denoiseCache = null
  }

  /**
   * Deterministically bakes a seamless periodic 256x256 RGBA8 silver-halide dye-cloud
   * grain texture using Box-Muller Gaussian sampling and toroidal 3x3 neighbor clumping.
   */
  private createGrainTexture(gl: WebGL2RenderingContext): WebGLTexture | null {
    const size = 256
    const total = size * size
    const channels = [
      new Float32Array(total),
      new Float32Array(total),
      new Float32Array(total),
    ]

    // Deterministic Mulberry32 PRNG so grain stays consistent across reloads/context restores
    let seed = 0x9e3779b9
    const rand = (): number => {
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }

    for (let c = 0; c < 3; c++) {
      const buf = channels[c]
      for (let i = 0; i < total; i += 2) {
        const u1 = Math.max(1e-6, rand())
        const u2 = rand()
        const mag = Math.sqrt(-2 * Math.log(u1))
        const theta = 2 * Math.PI * u2
        buf[i] = mag * Math.cos(theta)
        if (i + 1 < total) buf[i + 1] = mag * Math.sin(theta)
      }
    }

    const rgba = new Uint8Array(total * 4)
    const mask = size - 1
    for (let c = 0; c < 3; c++) {
      const src = channels[c]
      const clumped = new Float32Array(total)
      let sumSq = 0
      for (let y = 0; y < size; y++) {
        const ym = ((y - 1) & mask) * size
        const y0 = y * size
        const yp = ((y + 1) & mask) * size
        for (let x = 0; x < size; x++) {
          const xm = (x - 1) & mask
          const xp = (x + 1) & mask
          const v =
            src[y0 + x] * 0.52 +
            (src[y0 + xm] + src[y0 + xp] + src[ym + x] + src[yp + x]) * 0.09 +
            (src[ym + xm] + src[ym + xp] + src[yp + xm] + src[yp + xp]) * 0.03
          clumped[y0 + x] = v
          sumSq += v * v
        }
      }
      const std = Math.sqrt(sumSq / total) || 1
      const scale = 0.18 / std
      for (let i = 0; i < total; i++) {
        rgba[i * 4 + c] = Math.max(0, Math.min(255, Math.round((0.5 + clumped[i] * scale) * 255)))
      }
    }
    for (let i = 0; i < total; i++) {
      rgba[i * 4 + 3] = Math.round((rgba[i * 4] + rgba[i * 4 + 1] + rgba[i * 4 + 2]) / 3)
    }

    const tex = gl.createTexture()
    if (!tex) return null
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba)
    return tex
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

  private createProgramBase(fragSrc: string): ShaderBase | null {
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
    if (!program) {
      gl.deleteShader(vert)
      gl.deleteShader(frag)
      return null
    }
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
    return { program, vert, frag }
  }

  private createFbo(width: number, height: number, useFloat: boolean): FboTarget | null {
    const gl = this.gl
    if (!gl) return null
    const tex = gl.createTexture()
    const fbo = gl.createFramebuffer()
    if (!tex || !fbo) {
      if (tex) gl.deleteTexture(tex)
      if (fbo) gl.deleteFramebuffer(fbo)
      return null
    }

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

  private releaseHistoryFbos() {
    this.deleteFbo(this.historyFbos[0])
    this.deleteFbo(this.historyFbos[1])
    this.historyFbos = [null, null]
    this.hasHistory = false
    this.historyIdx = 0
  }

  private ensureHistoryFbos(width: number, height: number): boolean {
    const a = this.historyFbos[0]
    const b = this.historyFbos[1]
    if (a && b && a.width === width && a.height === height) return true
    this.releaseHistoryFbos()
    const nextA = this.createFbo(width, height, false)
    const nextB = this.createFbo(width, height, false)
    if (!nextA || !nextB) {
      this.deleteFbo(nextA)
      this.deleteFbo(nextB)
      return false
    }
    this.historyFbos = [nextA, nextB]
    return true
  }

  private releaseCasFbo() {
    this.deleteFbo(this.casFbo)
    this.casFbo = null
  }

  private ensureCasFbo(width: number, height: number): FboTarget | null {
    if (this.casFbo && this.casFbo.width === width && this.casFbo.height === height) {
      return this.casFbo
    }
    this.releaseCasFbo()
    this.casFbo = this.createFbo(width, height, false)
    return this.casFbo
  }

  private releaseHalationFbos() {
    this.deleteFbo(this.halationFboA)
    this.deleteFbo(this.halationFboB)
    this.halationFboA = null
    this.halationFboB = null
  }

  private ensureHalationFbos(fullW: number, fullH: number): boolean {
    const qw = Math.max(1, Math.ceil(fullW / 4))
    const qh = Math.max(1, Math.ceil(fullH / 4))
    if (
      this.halationFboA &&
      this.halationFboB &&
      this.halationFboA.width === qw &&
      this.halationFboA.height === qh
    ) {
      return true
    }
    this.releaseHalationFbos()
    const a = this.createFbo(qw, qh, false)
    const b = this.createFbo(qw, qh, false)
    if (!a || !b) {
      this.deleteFbo(a)
      this.deleteFbo(b)
      return false
    }
    this.halationFboA = a
    this.halationFboB = b
    return true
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

    // Release old-size lazy FBOs; they are allocated strictly on demand when their effect is active
    this.releaseHistoryFbos()
    this.releaseCasFbo()
    this.releaseHalationFbos()
    this.deleteFbo(this.doubleOutFbo)
    this.doubleOutFbo = null
    if (this.ndActive) {
      this.releaseNdFbos()
      this.ndFrameCount = 0
      this.ndAccumIdx = 0
    }
  }

  private releaseDoubleFbos() {
    this.deleteFbo(this.doubleRefFbo)
    this.deleteFbo(this.doubleOutFbo)
    this.doubleRefFbo = null
    this.doubleOutFbo = null
  }

  private ensureDoubleOutFbo(width: number, height: number): FboTarget | null {
    if (this.doubleOutFbo && this.doubleOutFbo.width === width && this.doubleOutFbo.height === height) {
      return this.doubleOutFbo
    }
    this.deleteFbo(this.doubleOutFbo)
    this.doubleOutFbo = this.createFbo(width, height, false)
    return this.doubleOutFbo
  }

  private releaseNdFbos() {
    this.deleteFbo(this.ndAccumFbos[0])
    this.deleteFbo(this.ndAccumFbos[1])
    this.deleteFbo(this.ndSrgbFbo)
    this.ndAccumFbos = [null, null]
    this.ndSrgbFbo = null
  }

  private ensureNdFbos(width: number, height: number): boolean {
    const a = this.ndAccumFbos[0]
    const b = this.ndAccumFbos[1]
    const s = this.ndSrgbFbo
    if (
      a &&
      b &&
      s &&
      a.width === width &&
      a.height === height &&
      b.width === width &&
      b.height === height &&
      s.width === width &&
      s.height === height
    ) {
      return true
    }
    this.releaseNdFbos()
    const nextA = this.createFbo(width, height, true)
    const nextB = this.createFbo(width, height, true)
    const nextS = this.createFbo(width, height, false)
    if (!nextA || !nextB || !nextS) {
      this.deleteFbo(nextA)
      this.deleteFbo(nextB)
      this.deleteFbo(nextS)
      return false
    }
    this.ndAccumFbos = [nextA, nextB]
    this.ndSrgbFbo = nextS
    this.ndFrameCount = 0
    this.ndAccumIdx = 0
    return true
  }

  private assistModeToInt(mode: AssistMode): number {
    if (mode === 'peaking') return 1
    if (mode === 'zebras') return 2
    if (mode === 'falsecolor') return 3
    return 0
  }

  private doubleBlendToInt(mode: DoubleBlend): number {
    if (mode === 'add') return 1
    if (mode === 'multiply') return 2
    return 0
  }

  isSupported(): boolean {
    return this.gl !== null && this.gradeProg !== null && !this.contextLost
  }

  /**
   * Returns true when no LUT, grading slider, VHS FX, stamp, digital zoom, split compare,
   * mirror capture, or active enhancement pass is modifying pixels (safe for raw track bypass).
   */
  isNeutral(): boolean {
    const g = this.grade
    const enhanceActive =
      !this.recordingTurbo &&
      (this.quality.denoise > 0.001 || this.quality.sharpness > 0.001)
    return (
      !this.hasActiveLut &&
      !g.lutId &&
      Math.abs(g.exposure) <= 0.001 &&
      Math.abs(g.contrast) <= 0.001 &&
      Math.abs(g.shadows) <= 0.001 &&
      Math.abs(g.highlights) <= 0.001 &&
      Math.abs(g.saturation) <= 0.001 &&
      Math.abs(g.temperature) <= 0.001 &&
      Math.abs(g.tint) <= 0.001 &&
      g.grain <= 0.005 &&
      g.halation <= 0.005 &&
      g.vignette <= 0.005 &&
      (g.gateWeave ?? 0) <= 0.001 &&
      !g.vhsEffect &&
      !this.stampEnabled &&
      !this.doubleActive &&
      !this.ndActive &&
      this.digitalZoom <= 1.001 &&
      !this.splitEnabled &&
      !this.quality.mirrorCapture &&
      !enhanceActive
    )
  }

  private applyGradeState(next: GradeParams) {
    this.grade = { ...next }
    if (next.halation <= 0.005) {
      this.releaseHalationFbos()
    }
  }

  private applyQualityState(next: QualityParams) {
    const denoiseOff = next.denoise <= 0.001
    const sharpOff = next.sharpness <= 0.001
    this.quality = { ...next }
    if (denoiseOff) {
      this.releaseHistoryFbos()
    }
    if (sharpOff) {
      this.releaseCasFbo()
    }
  }

  /** Coalesced state updater: updates grade, quality, and split compare with at most one render */
  setState(
    nextGrade: GradeParams,
    nextQuality: QualityParams,
    splitCompare?: { enabled: boolean; pos?: number }
  ) {
    this.applyGradeState(nextGrade)
    this.applyQualityState(nextQuality)
    if (splitCompare) {
      this.splitEnabled = splitCompare.enabled
      if (splitCompare.pos !== undefined) {
        this.splitPos = Math.max(0.02, Math.min(0.98, splitCompare.pos))
      }
    }
    if (this.activeVideo) {
      this.renderFrame(this.activeVideo, false)
    }
  }

  setGrade(next: GradeParams) {
    this.applyGradeState(next)
    if (this.activeVideo) {
      this.renderFrame(this.activeVideo, false)
    }
  }

  setQuality(next: QualityParams) {
    this.applyQualityState(next)
    if (this.activeVideo) {
      this.renderFrame(this.activeVideo, false)
    }
  }

  setRecordingMode(recording: boolean, mobileTurbo: boolean) {
    this.isRecording = recording
    this.recordingTurbo = recording && mobileTurbo
    if (this.recordingTurbo) {
      // Free transient FBOs while mobile recording bypasses denoise/CAS
      this.releaseHistoryFbos()
      this.releaseCasFbo()
    }
  }

  /** Sets preview-only cinema monitoring assist (never burned into captures or recordings). */
  setAssistMode(mode: AssistMode) {
    this.assistMode = mode
    if (this.activeVideo && !this.recordingTurbo) {
      this.renderFrame(this.activeVideo, false)
    }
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

  /**
   * Uploads a transparent overlay canvas (date / timecode / camcorder) using persistent texSubImage2D.
   * When `emissive` is true, composites additively in linear light before vignette & grain.
   */
  uploadStamp(canvas: HTMLCanvasElement | null, enabled: boolean, emissive = false) {
    this.stampEnabled = enabled && Boolean(canvas)
    this.stampEmissive = this.stampEnabled && emissive
    const gl = this.gl
    if (!gl || !this.stampTex || !canvas || !enabled) {
      if (this.activeVideo && !this.running && !this.recordingTurbo) {
        this.renderFrame(this.activeVideo, false)
      }
      return
    }
    gl.bindTexture(gl.TEXTURE_2D, this.stampTex)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
    if (canvas.width === this.stampWidth && canvas.height === this.stampHeight) {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, canvas)
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas)
      this.stampWidth = canvas.width
      this.stampHeight = canvas.height
    }
    // Avoid synchronous full-res render while rVFC/rAF or recording is already ticking
    if (this.activeVideo && !this.running && !this.recordingTurbo) {
      this.renderFrame(this.activeVideo, false)
    }
  }

  setLut(entry: LutEntry | null) {
    this.pendingLutEntry = entry
    if (!this.gl || !this.lutTex) return
    if (!entry) {
      this.hasActiveLut = false
      if (this.activeVideo && !this.running) {
        this.renderFrame(this.activeVideo, false)
      }
      return
    }
    const rgba = getLutRgbaData(entry)
    if (!rgba) {
      this.hasActiveLut = false
      return
    }
    const gl = this.gl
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
    // UNPACK_FLIP_Y_WEBGL stays false for Android Chrome ANGLE/Vulkan fast video upload path
    if (this.rawTexAllocated) {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, video)
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video)
      this.rawTexAllocated = true
    }
    return true
  }

  private runHalationPass(sourceTex: WebGLTexture, fullW: number, fullH: number): WebGLTexture | null {
    const gl = this.gl
    if (
      !gl ||
      !this.halationExtractProg ||
      !this.halationBlurProg ||
      !this.quadVao ||
      !this.ensureHalationFbos(fullW, fullH)
    ) {
      return null
    }
    const fboA = this.halationFboA!
    const fboB = this.halationFboB!
    const qw = fboA.width
    const qh = fboA.height
    const radius = 1.0 + this.grade.halation * 1.6

    gl.bindVertexArray(this.quadVao)
    gl.viewport(0, 0, qw, qh)

    // Extract & 4-tap downsample highlights into quarter-res FBO A
    gl.bindFramebuffer(gl.FRAMEBUFFER, fboA.fbo)
    gl.useProgram(this.halationExtractProg.program)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, sourceTex)
    gl.uniform2f(this.halationExtractProg.uTexel, 0.5 / fullW, 0.5 / fullH)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

    // Horizontal separable blur: A -> B
    gl.bindFramebuffer(gl.FRAMEBUFFER, fboB.fbo)
    gl.useProgram(this.halationBlurProg.program)
    gl.bindTexture(gl.TEXTURE_2D, fboA.tex)
    gl.uniform2f(this.halationBlurProg.uDir, radius / qw, 0)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

    // Vertical separable blur: B -> A
    gl.bindFramebuffer(gl.FRAMEBUFFER, fboA.fbo)
    gl.bindTexture(gl.TEXTURE_2D, fboB.tex)
    gl.uniform2f(this.halationBlurProg.uDir, 0, radius / qh)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

    return fboA.tex
  }

  private runDoubleBlendPass(currTex: WebGLTexture, width: number, height: number): WebGLTexture | null {
    const gl = this.gl
    if (
      !gl ||
      !this.doubleActive ||
      !this.doubleRefFbo ||
      !this.doubleBlendProg ||
      !this.quadVao
    ) {
      return null
    }
    const outFbo = this.ensureDoubleOutFbo(width, height)
    if (!outFbo) return null

    gl.bindVertexArray(this.quadVao)
    gl.viewport(0, 0, width, height)
    gl.bindFramebuffer(gl.FRAMEBUFFER, outFbo.fbo)
    gl.useProgram(this.doubleBlendProg.program)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, currTex)
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, this.doubleRefFbo.tex)
    gl.uniform1i(this.doubleBlendProg.uMode, this.doubleBlendToInt(this.doubleBlend))
    gl.uniform1f(this.doubleBlendProg.uMix, this.doubleMix)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    return outFbo.tex
  }

  private runNdAccumPass(currTex: WebGLTexture, width: number, height: number, shouldAccumulate: boolean): WebGLTexture | null {
    const gl = this.gl
    if (
      !gl ||
      !this.ndActive ||
      !this.ndAccumProg ||
      !this.linToSrgbProg ||
      !this.quadVao ||
      !this.ensureNdFbos(width, height)
    ) {
      return null
    }

    const prevFbo = this.ndAccumFbos[this.ndAccumIdx]!
    const nextFbo = this.ndAccumFbos[1 - this.ndAccumIdx]!
    const srgbFbo = this.ndSrgbFbo!
    const useLinear = nextFbo.isFloat ? 1 : 0

    gl.bindVertexArray(this.quadVao)
    gl.viewport(0, 0, width, height)

    if (shouldAccumulate) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, nextFbo.fbo)
      gl.useProgram(this.ndAccumProg.program)
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, currTex)
      gl.activeTexture(gl.TEXTURE1)
      gl.bindTexture(gl.TEXTURE_2D, prevFbo.tex)
      gl.uniform1f(this.ndAccumProg.uFrameCount, this.ndFrameCount)
      gl.uniform1i(this.ndAccumProg.uUseLinear, useLinear)
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

      this.ndAccumIdx = 1 - this.ndAccumIdx
      this.ndFrameCount += 1

      if (useLinear === 1) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, srgbFbo.fbo)
        gl.useProgram(this.linToSrgbProg.program)
        gl.activeTexture(gl.TEXTURE0)
        gl.bindTexture(gl.TEXTURE_2D, nextFbo.tex)
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
        return srgbFbo.tex
      }
      return nextFbo.tex
    }

    if (this.ndFrameCount === 0) return null
    return useLinear === 1 ? srgbFbo.tex : prevFbo.tex
  }

  private runPostFromRaw(
    sourceTex: WebGLTexture,
    mirror: boolean,
    allowSplit: boolean,
    allowAssist = true
  ) {
    const gl = this.gl
    if (!gl || !this.quadVao || !this.gradeProg) return

    const w = this.currentWidth
    const h = this.currentHeight
    gl.bindVertexArray(this.quadVao)

    // Pass 2: Lazy CAS sharpening (skip FBO allocation & render when sharpness is 0 or turbo)
    let gradeInputTex: WebGLTexture = sourceTex
    if (!this.recordingTurbo && this.quality.sharpness > 0.001 && this.casProg) {
      const casFbo = this.ensureCasFbo(w, h)
      if (casFbo) {
        gl.viewport(0, 0, w, h)
        gl.bindFramebuffer(gl.FRAMEBUFFER, casFbo.fbo)
        gl.useProgram(this.casProg.program)
        gl.activeTexture(gl.TEXTURE0)
        gl.bindTexture(gl.TEXTURE_2D, sourceTex)
        const cc = this.casCache
        if (!cc || cc.w !== w || cc.h !== h) {
          gl.uniform2f(this.casProg.uTexel, 1 / w, 1 / h)
        }
        if (!cc || cc.sharpness !== this.quality.sharpness) {
          gl.uniform1f(this.casProg.uSharpness, this.quality.sharpness)
        }
        this.casCache = { w, h, sharpness: this.quality.sharpness }
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
        gradeInputTex = casFbo.tex
      }
    }

    // Optional quarter-res halation pass (runs at 1/16th pixel count)
    const g = this.grade
    let halationTex: WebGLTexture | null = null
    if (g.halation > 0.005) {
      halationTex = this.runHalationPass(gradeInputTex, w, h)
    }

    // Pass 3: Grade + 4-tap tetrahedral 3D LUT -> Screen canvas
    gl.viewport(0, 0, w, h)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.useProgram(this.gradeProg.program)

    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, gradeInputTex)
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, this.rawTex)
    gl.activeTexture(gl.TEXTURE2)
    gl.bindTexture(gl.TEXTURE_3D, this.lutTex)
    gl.activeTexture(gl.TEXTURE3)
    gl.bindTexture(gl.TEXTURE_2D, this.stampTex)
    if (halationTex) {
      gl.activeTexture(gl.TEXTURE4)
      gl.bindTexture(gl.TEXTURE_2D, halationTex)
    }
    if (this.grainTex) {
      gl.activeTexture(gl.TEXTURE5)
      gl.bindTexture(gl.TEXTURE_2D, this.grainTex)
    }

    const useLut = this.hasActiveLut ? 1 : 0
    const stampEnabled = this.stampEnabled ? 1 : 0
    const stampEmissive = this.stampEmissive ? 1 : 0
    const needsPreLinear =
      Math.abs(g.exposure) > 0.001 || Math.abs(g.temperature) > 0.001 || Math.abs(g.tint) > 0.001
        ? 1
        : 0
    const needsPostLinear =
      Math.abs(g.contrast) > 0.001 ||
      Math.abs(g.shadows) > 0.001 ||
      Math.abs(g.highlights) > 0.001 ||
      Math.abs(g.saturation) > 0.001
        ? 1
        : 0
    const mirrorInt = mirror ? 1 : 0
    const splitInt = allowSplit && this.splitEnabled ? 1 : 0
    const vhsInt = g.vhsEffect ? 1 : 0
    const halationAmt = halationTex ? g.halation : 0
    const gateWeave = Math.max(0, Math.min(1, g.gateWeave ?? 0))
    const assistInt =
      allowAssist && !this.isRecording ? this.assistModeToInt(this.assistMode) : 0
    const openP = allowAssist && !this.isRecording ? this.sampleOpenProgress() : 1

    const gc = this.gradeCache
    const gp = this.gradeProg

    // Time updates for animated grain, VHS jitter, gate weave, or zebra stripes
    if (g.grain > 0.005 || vhsInt === 1 || gateWeave > 0.001 || assistInt === 2) {
      gl.uniform1f(gp.uTime, (performance.now() - this.startTime) / 1000)
    }

    if (!gc || gc.useLut !== useLut) gl.uniform1i(gp.uUseLut, useLut)
    if (!gc || gc.stampEnabled !== stampEnabled) gl.uniform1i(gp.uStampEnabled, stampEnabled)
    if (!gc || gc.stampEmissive !== stampEmissive) gl.uniform1i(gp.uStampEmissive, stampEmissive)
    if (!gc || gc.lutSize !== this.activeLutSize) gl.uniform1f(gp.uLutSize, this.activeLutSize)
    if (!gc || gc.lutIntensity !== g.lutIntensity) gl.uniform1f(gp.uLutIntensity, g.lutIntensity)
    if (!gc || gc.needsPreLinear !== needsPreLinear) gl.uniform1i(gp.uNeedsPreLinear, needsPreLinear)
    if (!gc || gc.needsPostLinear !== needsPostLinear) gl.uniform1i(gp.uNeedsPostLinear, needsPostLinear)
    if (!gc || gc.resW !== w || gc.resH !== h) gl.uniform2f(gp.uResolution, w, h)
    if (!gc || gc.mirror !== mirrorInt) gl.uniform1i(gp.uMirror, mirrorInt)
    if (!gc || gc.zoom !== this.digitalZoom) gl.uniform1f(gp.uZoom, this.digitalZoom)
    if (!gc || gc.splitEnabled !== splitInt) gl.uniform1i(gp.uSplitEnabled, splitInt)
    if (!gc || gc.splitPos !== this.splitPos) gl.uniform1f(gp.uSplitPos, this.splitPos)
    if (!gc || gc.exposure !== g.exposure) gl.uniform1f(gp.uExposure, g.exposure)
    if (!gc || gc.contrast !== g.contrast) gl.uniform1f(gp.uContrast, g.contrast)
    if (!gc || gc.shadows !== g.shadows) gl.uniform1f(gp.uShadows, g.shadows)
    if (!gc || gc.highlights !== g.highlights) gl.uniform1f(gp.uHighlights, g.highlights)
    if (!gc || gc.saturation !== g.saturation) gl.uniform1f(gp.uSaturation, g.saturation)
    if (!gc || gc.temperature !== g.temperature) gl.uniform1f(gp.uTemperature, g.temperature)
    if (!gc || gc.tint !== g.tint) gl.uniform1f(gp.uTint, g.tint)
    if (!gc || gc.grain !== g.grain) gl.uniform1f(gp.uGrain, g.grain)
    if (!gc || gc.grainSize !== g.grainSize) gl.uniform1f(gp.uGrainSize, g.grainSize)
    if (!gc || gc.halation !== halationAmt) gl.uniform1f(gp.uHalation, halationAmt)
    if (!gc || gc.vignette !== g.vignette) gl.uniform1f(gp.uVignette, g.vignette)
    if (!gc || gc.gateWeave !== gateWeave) gl.uniform1f(gp.uGateWeave, gateWeave)
    if (!gc || gc.vhsEffect !== vhsInt) gl.uniform1i(gp.uVhsEffect, vhsInt)
    if (!gc || gc.assistMode !== assistInt) gl.uniform1i(gp.uAssistMode, assistInt)
    if (!gc || gc.openP !== openP) gl.uniform1f(gp.uOpenP, openP)

    this.gradeCache = {
      useLut,
      stampEnabled,
      stampEmissive,
      lutSize: this.activeLutSize,
      lutIntensity: g.lutIntensity,
      needsPreLinear,
      needsPostLinear,
      resW: w,
      resH: h,
      mirror: mirrorInt,
      zoom: this.digitalZoom,
      splitEnabled: splitInt,
      splitPos: this.splitPos,
      exposure: g.exposure,
      contrast: g.contrast,
      shadows: g.shadows,
      highlights: g.highlights,
      saturation: g.saturation,
      temperature: g.temperature,
      tint: g.tint,
      grain: g.grain,
      grainSize: g.grainSize,
      halation: halationAmt,
      vignette: g.vignette,
      gateWeave,
      vhsEffect: vhsInt,
      assistMode: assistInt,
      openP,
    }

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
  }

  renderFrame(
    video: HTMLVideoElement,
    forceUpload = false,
    mirror = this.quality.mirrorPreview,
    allowSplit = true,
    allowAssist = true
  ) {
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

    let inputTex: WebGLTexture = this.rawTex

    if (this.ndActive) {
      const ndTex = this.runNdAccumPass(inputTex, w, h, shouldUpload)
      if (ndTex) inputTex = ndTex
    } else if (this.doubleActive) {
      const blendedTex = this.runDoubleBlendPass(inputTex, w, h)
      if (blendedTex) inputTex = blendedTex
    } else {
      const wantDenoise = !this.recordingTurbo && this.quality.denoise > 0.001
      if (wantDenoise && this.ensureHistoryFbos(w, h) && this.quadVao) {
        const prevFbo = this.historyFbos[this.historyIdx]!
        const nextFbo = this.historyFbos[1 - this.historyIdx]!

        if (shouldUpload) {
          gl.bindVertexArray(this.quadVao)
          gl.viewport(0, 0, w, h)
          gl.bindFramebuffer(gl.FRAMEBUFFER, nextFbo.fbo)
          gl.useProgram(this.denoiseProg.program)

          gl.activeTexture(gl.TEXTURE0)
          gl.bindTexture(gl.TEXTURE_2D, this.rawTex)
          gl.activeTexture(gl.TEXTURE1)
          gl.bindTexture(gl.TEXTURE_2D, prevFbo.tex)

          const dc = this.denoiseCache
          const hasHistInt = this.hasHistory ? 1 : 0
          if (!dc || dc.w !== w || dc.h !== h) {
            gl.uniform2f(this.denoiseProg.uTexel, 1 / w, 1 / h)
          }
          if (!dc || dc.strength !== this.quality.denoise) {
            gl.uniform1f(this.denoiseProg.uStrength, this.quality.denoise)
          }
          if (!dc || dc.hasHistory !== hasHistInt) {
            gl.uniform1i(this.denoiseProg.uHasHistory, hasHistInt)
          }
          this.denoiseCache = { w, h, strength: this.quality.denoise, hasHistory: hasHistInt }

          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

          this.historyIdx = 1 - this.historyIdx
          this.hasHistory = true
          inputTex = nextFbo.tex
        } else if (this.hasHistory) {
          inputTex = prevFbo.tex
        }
      }
    }

    this.runPostFromRaw(inputTex, mirror, allowSplit, allowAssist)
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

  /**
   * Triggers the preview-only curved glass barrel unwarp opening.
   * Respects `prefers-reduced-motion: reduce` and is always bypassed on capture/record.
   */
  triggerOpenAnimation(durationMs = 860) {
    if (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      this.openActive = false
      this.openProgress = 1
      return
    }
    this.openDurationMs = Math.max(240, durationMs)
    this.openStartMs = performance.now()
    this.openActive = true
    this.openProgress = 0
  }

  isOpenAnimating(): boolean {
    return this.openActive
  }

  private sampleOpenProgress(): number {
    if (!this.openActive) return 1
    const raw = (performance.now() - this.openStartMs) / this.openDurationMs
    if (raw >= 1) {
      this.openActive = false
      this.openProgress = 1
      return 1
    }
    const t = Math.max(0, raw)
    // Cinetic exponential out: fast initial flatten, long gentle optical settle
    const k = 5.4
    this.openProgress = (1 - Math.exp(-k * t)) / (1 - Math.exp(-k))
    return this.openProgress
  }

  startRenderLoop(video: HTMLVideoElement) {
    this.stopRenderLoop()
    if (!this.isSupported()) return
    this.activeVideo = video as VideoWithRVFC
    this.running = true

    const scheduleNext = () => {
      if (!this.running || !this.activeVideo) return
      // Run at display rAF rate while the anamorphic opening plays (silky 60fps even on 30fps cams),
      // then drop back cleanly to requestVideoFrameCallback for battery efficiency.
      if (this.openActive) {
        this.rafId = requestAnimationFrame(() => {
          this.rafId = null
          if (!this.running || !this.activeVideo) return
          this.renderFrame(this.activeVideo)
          scheduleNext()
        })
      } else if (typeof this.activeVideo.requestVideoFrameCallback === 'function') {
        this.rvfcId = this.activeVideo.requestVideoFrameCallback(() => {
          this.rvfcId = null
          if (!this.running || !this.activeVideo) return
          this.renderFrame(this.activeVideo)
          scheduleNext()
        })
      } else {
        this.rafId = requestAnimationFrame(() => {
          this.rafId = null
          if (!this.running || !this.activeVideo) return
          this.renderFrame(this.activeVideo)
          scheduleNext()
        })
      }
    }

    // Render immediately once so UI doesn't wait for next tick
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

  private canvasToBlob(mime: string, quality: number): Promise<Blob | null> {
    return new Promise((resolve) => {
      this.canvas.toBlob((blob) => resolve(blob), mime, mime === 'image/png' ? undefined : quality)
    })
  }

  // --- Optical Double-Exposure (lazy FBO, 0 idle VRAM) ---

  /** Freezes the current raw camera frame into a lazy FBO and enables live ghost blend preview. */
  captureDoubleRef(): boolean {
    const gl = this.gl
    if (!gl || !this.isSupported() || !this.doubleBlendProg || !this.quadVao || !this.rawTex) {
      return false
    }
    if (!this.rawTexAllocated && this.activeVideo) {
      if (!this.uploadVideoFrame(this.activeVideo)) return false
    }
    const w = this.currentWidth
    const h = this.currentHeight
    if (!w || !h || !this.rawTexAllocated) return false

    this.releaseDoubleFbos()
    const refFbo = this.createFbo(w, h, false)
    if (!refFbo) return false

    gl.bindVertexArray(this.quadVao)
    gl.viewport(0, 0, w, h)
    gl.bindFramebuffer(gl.FRAMEBUFFER, refFbo.fbo)
    gl.useProgram(this.doubleBlendProg.program)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.rawTex)
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, this.rawTex)
    gl.uniform1i(this.doubleBlendProg.uMode, -1)
    gl.uniform1f(this.doubleBlendProg.uMix, this.doubleMix)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

    this.doubleRefFbo = refFbo
    this.doubleActive = true
    if (this.activeVideo) {
      this.renderFrame(this.activeVideo, false)
    }
    return true
  }

  setDoubleBlend(mode: DoubleBlend, mix = this.doubleMix) {
    this.doubleBlend = mode
    this.doubleMix = Math.max(0, Math.min(1, mix))
    if (this.activeVideo && this.doubleActive) {
      this.renderFrame(this.activeVideo, false)
    }
  }

  isDoubleActive(): boolean {
    return this.doubleActive
  }

  async captureDoubleFrame(
    format: CaptureFormat | string = this.quality.captureFormat,
    quality: number = this.quality.captureQuality
  ): Promise<Blob | null> {
    if (!this.isSupported() || !this.doubleActive || !this.doubleRefFbo || !this.rawTex) {
      return null
    }
    if (this.activeVideo) {
      this.uploadVideoFrame(this.activeVideo)
    }
    const w = this.currentWidth
    const h = this.currentHeight
    if (!w || !h) return null

    const blendedTex = this.runDoubleBlendPass(this.rawTex, w, h) ?? this.rawTex
    this.runPostFromRaw(blendedTex, this.quality.mirrorCapture, false, false)
    const blob = await this.canvasToBlob(format, quality)
    if (this.activeVideo) {
      this.renderFrame(this.activeVideo, false, this.quality.mirrorPreview, true, true)
    }
    return blob
  }

  clearDoubleRef() {
    this.doubleActive = false
    this.releaseDoubleFbos()
    if (this.activeVideo) {
      this.renderFrame(this.activeVideo, false)
    }
  }

  // --- Live ND Shutter-Drag Accumulator (lazy FBO, 0 idle VRAM) ---

  beginNdDrag() {
    this.releaseNdFbos()
    this.ndFrameCount = 0
    this.ndAccumIdx = 0
    this.ndActive = true
    if (this.activeVideo && this.rawTexAllocated && this.rawTex) {
      const ndTex = this.runNdAccumPass(this.rawTex, this.currentWidth, this.currentHeight, true)
      if (ndTex) {
        this.runPostFromRaw(ndTex, this.quality.mirrorPreview, true, true)
      }
    }
  }

  isNdActive(): boolean {
    return this.ndActive
  }

  getNdFrameCount(): number {
    return this.ndFrameCount
  }

  async finishNdDrag(
    format: CaptureFormat | string = this.quality.captureFormat,
    quality: number = this.quality.captureQuality
  ): Promise<Blob | null> {
    if (!this.isSupported() || !this.ndActive) {
      this.cancelNdDrag()
      return null
    }
    try {
      if (this.ndFrameCount === 0 && this.activeVideo && this.uploadVideoFrame(this.activeVideo) && this.rawTex) {
        this.runNdAccumPass(this.rawTex, this.currentWidth, this.currentHeight, true)
      }
      if (this.ndFrameCount === 0) return null

      const ndTex = this.runNdAccumPass(this.rawTex!, this.currentWidth, this.currentHeight, false)
      if (!ndTex) return null

      this.runPostFromRaw(ndTex, this.quality.mirrorCapture, false, false)
      return await this.canvasToBlob(format, quality)
    } finally {
      this.ndActive = false
      this.ndFrameCount = 0
      this.ndAccumIdx = 0
      this.releaseNdFbos()
      if (this.activeVideo) {
        this.renderFrame(this.activeVideo, false, this.quality.mirrorPreview, true, true)
      }
    }
  }

  cancelNdDrag() {
    this.ndActive = false
    this.ndFrameCount = 0
    this.ndAccumIdx = 0
    this.releaseNdFbos()
    if (this.activeVideo) {
      this.renderFrame(this.activeVideo, false)
    }
  }

  // --- Digital Negative & Offline Darkroom Re-Grade ---

  /** Exports the clean un-graded pre-LUT, pre-stamp raw camera frame (honoring mirrorCapture). */
  async captureRawFrame(
    format: CaptureFormat | string = this.quality.captureFormat,
    quality: number = this.quality.captureQuality
  ): Promise<Blob | null> {
    const gl = this.gl
    if (!gl || !this.isSupported() || !this.rawBlitProg || !this.quadVao || !this.rawTex) {
      return null
    }
    if (this.activeVideo) {
      this.uploadVideoFrame(this.activeVideo)
    }
    const w = this.currentWidth
    const h = this.currentHeight
    if (!w || !h || !this.rawTexAllocated) return null

    gl.bindVertexArray(this.quadVao)
    gl.viewport(0, 0, w, h)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.useProgram(this.rawBlitProg.program)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.rawTex)
    gl.uniform1i(this.rawBlitProg.uMirror, this.quality.mirrorCapture ? 1 : 0)
    gl.uniform1f(this.rawBlitProg.uZoom, this.digitalZoom)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

    const blob = await this.canvasToBlob(format, quality)
    if (this.activeVideo) {
      this.renderFrame(this.activeVideo, false, this.quality.mirrorPreview, true, true)
    }
    return blob
  }

  /**
   * Grades any saved photo through the active WebGL2 LUT, sliders, halation, grain,
   * vignette, and stamp pipeline for offline darkroom re-grading.
   */
  async gradeImageToBlob(
    source: HTMLImageElement | ImageBitmap | HTMLCanvasElement,
    format: CaptureFormat | string = this.quality.captureFormat,
    quality: number = this.quality.captureQuality
  ): Promise<Blob | null> {
    const gl = this.gl
    if (!gl || !this.isSupported() || !this.gradeProg || !this.quadVao) return null

    const rawW = source instanceof HTMLImageElement ? source.naturalWidth || source.width : source.width
    const rawH = source instanceof HTMLImageElement ? source.naturalHeight || source.height : source.height
    if (!rawW || !rawH) return null

    const maxTexSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number
    const scale = Math.max(rawW, rawH) > maxTexSize ? maxTexSize / Math.max(rawW, rawH) : 1
    const targetW = Math.max(1, Math.round(rawW * scale))
    const targetH = Math.max(1, Math.round(rawH * scale))

    const wasRunning = this.running
    this.stopRenderLoop()

    const prevW = this.currentWidth
    const prevH = this.currentHeight
    const prevCanvasW = this.canvas.width
    const prevCanvasH = this.canvas.height
    const prevZoom = this.digitalZoom
    const prevTurbo = this.recordingTurbo
    const sizeChanged = targetW !== prevW || targetH !== prevH

    const srcTex = gl.createTexture()
    if (!srcTex) {
      if (wasRunning && this.activeVideo) this.startRenderLoop(this.activeVideo)
      return null
    }

    try {
      gl.bindTexture(gl.TEXTURE_2D, srcTex)
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source)

      this.currentWidth = targetW
      this.currentHeight = targetH
      this.canvas.width = targetW
      this.canvas.height = targetH
      this.digitalZoom = 1
      this.recordingTurbo = true // Skip temporal/camera CAS FBOs for clean still re-grade
      this.gradeCache = null

      this.runPostFromRaw(srcTex, false, false, false)
      return await this.canvasToBlob(format, quality)
    } finally {
      gl.deleteTexture(srcTex)
      this.currentWidth = prevW
      this.currentHeight = prevH
      this.canvas.width = prevCanvasW
      this.canvas.height = prevCanvasH
      this.digitalZoom = prevZoom
      this.recordingTurbo = prevTurbo
      this.gradeCache = null
      this.casCache = null
      if (sizeChanged) {
        this.releaseHalationFbos()
      }
      if (wasRunning && this.activeVideo) {
        this.startRenderLoop(this.activeVideo)
      }
    }
  }

  async captureSingleFrame(
    video: HTMLVideoElement,
    mime: CaptureFormat = this.quality.captureFormat,
    quality: number = this.quality.captureQuality
  ): Promise<{ blob: Blob; width: number; height: number } | null> {
    if (!this.isSupported()) return null
    // Force fresh render right before toBlob (no preserveDrawingBuffer overhead, no assists!)
    this.renderFrame(video, true, this.quality.mirrorCapture, false, false)
    const blob = await this.canvasToBlob(mime, quality)
    if (!blob) return null
    // Restore preview mirror & assist state cleanly for next display frame
    this.renderFrame(video, false, this.quality.mirrorPreview, true, true)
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
   * against frame 0, then runs CAS + LUT grade. Burst FBOs are allocated ONLY for the
   * duration of the burst and deleted immediately afterward to keep 4K idle VRAM tiny.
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
      !this.rawTex
    ) {
      const single = await this.captureSingleFrame(video, mime, quality)
      return single ? { ...single, frames: 1 } : null
    }

    const total = Math.max(2, Math.min(12, Math.round(frameCount)))
    const v = video as VideoWithRVFC
    const wasRunning = this.running
    this.stopRenderLoop()

    let burstRefFbo: FboTarget | null = null
    let burstAccumA: FboTarget | null = null
    let burstAccumB: FboTarget | null = null
    let burstSrgbFbo: FboTarget | null = null

    try {
      let accumIdx = 0
      let captured = 0

      for (let i = 0; i < total; i++) {
        if (i > 0) await this.waitNextVideoFrame(v)
        if (!this.uploadVideoFrame(video)) continue

        const w = this.currentWidth
        const h = this.currentHeight

        // Lazily allocate burst FBOs once we know the frame size
        if (!burstRefFbo) {
          burstRefFbo = this.createFbo(w, h, true)
          burstAccumA = this.createFbo(w, h, true)
          burstAccumB = this.createFbo(w, h, true)
          burstSrgbFbo = this.createFbo(w, h, false)
          if (!burstRefFbo || !burstAccumA || !burstAccumB || !burstSrgbFbo) {
            const single = await this.captureSingleFrame(video, mime, quality)
            return single ? { ...single, frames: 1 } : null
          }
        }

        const accumPair: [FboTarget, FboTarget] = [burstAccumA!, burstAccumB!]
        gl.bindVertexArray(this.quadVao)
        gl.viewport(0, 0, w, h)

        // Snapshot frame 0 as reference for motion rejection
        if (captured === 0) {
          gl.bindFramebuffer(gl.FRAMEBUFFER, burstRefFbo.fbo)
          gl.useProgram(this.burstProg.program)
          gl.activeTexture(gl.TEXTURE0)
          gl.bindTexture(gl.TEXTURE_2D, this.rawTex)
          gl.activeTexture(gl.TEXTURE1)
          gl.bindTexture(gl.TEXTURE_2D, this.rawTex)
          gl.activeTexture(gl.TEXTURE2)
          gl.bindTexture(gl.TEXTURE_2D, this.rawTex)
          gl.uniform1f(this.burstProg.uFrameIndex, 0)
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
        }

        const prevAccum = accumPair[accumIdx]
        const nextAccum = accumPair[1 - accumIdx]

        gl.bindFramebuffer(gl.FRAMEBUFFER, nextAccum.fbo)
        gl.useProgram(this.burstProg.program)
        gl.activeTexture(gl.TEXTURE0)
        gl.bindTexture(gl.TEXTURE_2D, this.rawTex)
        gl.activeTexture(gl.TEXTURE1)
        gl.bindTexture(gl.TEXTURE_2D, burstRefFbo.tex)
        gl.activeTexture(gl.TEXTURE2)
        gl.bindTexture(gl.TEXTURE_2D, prevAccum.tex)
        gl.uniform1f(this.burstProg.uFrameIndex, captured)
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

        accumIdx = 1 - accumIdx
        captured += 1
      }

      if (captured === 0 || !burstAccumA || !burstAccumB || !burstSrgbFbo) return null

      // Convert accumulated linear buffer back to sRGB
      const finalAccum = accumIdx === 0 ? burstAccumA : burstAccumB
      gl.bindFramebuffer(gl.FRAMEBUFFER, burstSrgbFbo.fbo)
      gl.useProgram(this.linToSrgbProg.program)
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, finalAccum.tex)
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

      // Run CAS + 3D LUT + Film Grade on stacked image without split divider or assists
      this.runPostFromRaw(burstSrgbFbo.tex, this.quality.mirrorCapture, false, false)

      const blob = await this.canvasToBlob(mime, quality)
      if (!blob) return null
      return { blob, width: this.currentWidth, height: this.currentHeight, frames: captured }
    } finally {
      // Immediately reclaim ~232 MB at 4K once burst finishes
      this.deleteFbo(burstRefFbo)
      this.deleteFbo(burstAccumA)
      this.deleteFbo(burstAccumB)
      this.deleteFbo(burstSrgbFbo)
      if (wasRunning && this.activeVideo) {
        this.startRenderLoop(this.activeVideo)
      }
    }
  }

  private deleteProgramBase(bundle: ShaderBase | null) {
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
    this.releaseHistoryFbos()
    this.releaseCasFbo()
    this.releaseHalationFbos()
    this.releaseDoubleFbos()
    this.releaseNdFbos()

    if (this.rawTex) gl.deleteTexture(this.rawTex)
    if (this.lutTex) gl.deleteTexture(this.lutTex)
    if (this.stampTex) gl.deleteTexture(this.stampTex)
    if (this.grainTex) gl.deleteTexture(this.grainTex)
    if (this.quadBuf) gl.deleteBuffer(this.quadBuf)
    if (this.quadVao) gl.deleteVertexArray(this.quadVao)

    this.deleteProgramBase(this.denoiseProg)
    this.deleteProgramBase(this.casProg)
    this.deleteProgramBase(this.halationExtractProg)
    this.deleteProgramBase(this.halationBlurProg)
    this.deleteProgramBase(this.burstProg)
    this.deleteProgramBase(this.linToSrgbProg)
    this.deleteProgramBase(this.rawBlitProg)
    this.deleteProgramBase(this.doubleBlendProg)
    this.deleteProgramBase(this.ndAccumProg)
    this.deleteProgramBase(this.gradeProg)

    this.activeVideo = null
    this.gl = null
  }
}
