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

// Pass 3: Single-pass pre-LUT linear WB/exposure + 4-tap tetrahedral 3D LUT +
// subtractive CMY film saturation + quarter-res halation + organic grain + VHS physics + stamp.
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

uniform int u_useLut;
uniform int u_stampEnabled;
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

// Inigo Quilez 2D -> 1D hash (highp to avoid periodic artifacts at 4K)
highp float hash12(highp vec2 p) {
  highp vec3 p3 = fract(vec3(p.x, p.y, p.x) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

highp float vnoise(highp vec2 p) {
  highp vec2 i = floor(p);
  highp vec2 f = fract(p);
  highp float a = hash12(i);
  highp float b = hash12(i + vec2(1.0, 0.0));
  highp float c = hash12(i + vec2(0.0, 1.0));
  highp float d = hash12(i + vec2(1.0, 1.0));
  highp vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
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
      c1 = texelFetch(u_lut, ivec3(p0.x, p1.y, p0.z), 0).rgb;
      c2 = texelFetch(u_lut, ivec3(p1.x, p1.y, p0.z), 0).rgb;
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

  // Resolution-independent, density-weighted film grain (luma-biased)
  if (u_grain > 0.005) {
    highp float cell = max(u_grainSize, 0.75);
    highp vec2 pxCoord = v_uv * u_resolution;
    highp float seed = floor(u_time * 24.0) * 19.17;
    highp vec2 gp = (pxCoord + vec2(seed * 7.3, seed * 13.7)) / cell;

    float nR = float(vnoise(gp + vec2(17.31, 91.07)));
    float nG = float(vnoise(gp + vec2(313.71, 717.13)));
    float nB = float(vnoise(gp + vec2(547.91, 991.37)));
    float nLuma = (nR + nG + nB) * 0.333333;
    vec3 noise = mix(vec3(nLuma), vec3(nR, nG, nB), 0.22) - 0.5;

    float L = clamp(dot(srgb, LUMA709), 0.0, 1.0);
    float w = sqrt(max(L * (1.0 - L), 0.0)) * 2.0;
    w *= mix(1.2, 0.7, smoothstep(0.5, 0.95, L));
    w = mix(0.28, 1.0, w);

    srgb = clamp(srgb + noise * u_grain * 0.22 * w, 0.0, 1.0);
  }

  // Burn-in stamp / watermark drawn in un-mirrored screen space (top-at-t=0)
  if (u_stampEnabled == 1) {
    vec4 st = texture(u_stamp, screenUv);
    srgb = mix(srgb, st.rgb, st.a);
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

interface GradeBundle extends ShaderBase {
  uImage: WebGLUniformLocation | null
  uRaw: WebGLUniformLocation | null
  uLut: WebGLUniformLocation | null
  uStamp: WebGLUniformLocation | null
  uHalationTex: WebGLUniformLocation | null
  uUseLut: WebGLUniformLocation | null
  uStampEnabled: WebGLUniformLocation | null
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
  uVhsEffect: WebGLUniformLocation | null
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
  vhsEffect: number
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
  private gradeProg: GradeBundle | null = null

  private rawTex: WebGLTexture | null = null
  private lutTex: WebGLTexture | null = null
  private stampTex: WebGLTexture | null = null
  private stampWidth = 0
  private stampHeight = 0
  private stampEnabled = false
  private digitalZoom = 1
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

    const gBase = this.createProgramBase(GRADE_FRAG_SRC)
    this.gradeProg = gBase
      ? {
          ...gBase,
          uImage: gl.getUniformLocation(gBase.program, 'u_image'),
          uRaw: gl.getUniformLocation(gBase.program, 'u_raw'),
          uLut: gl.getUniformLocation(gBase.program, 'u_lut'),
          uStamp: gl.getUniformLocation(gBase.program, 'u_stamp'),
          uHalationTex: gl.getUniformLocation(gBase.program, 'u_halationTex'),
          uUseLut: gl.getUniformLocation(gBase.program, 'u_useLut'),
          uStampEnabled: gl.getUniformLocation(gBase.program, 'u_stampEnabled'),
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
          uVhsEffect: gl.getUniformLocation(gBase.program, 'u_vhsEffect'),
        }
      : null
    if (this.gradeProg) {
      gl.useProgram(this.gradeProg.program)
      gl.uniform1i(this.gradeProg.uImage, 0)
      gl.uniform1i(this.gradeProg.uRaw, 1)
      gl.uniform1i(this.gradeProg.uLut, 2)
      gl.uniform1i(this.gradeProg.uStamp, 3)
      gl.uniform1i(this.gradeProg.uHalationTex, 4)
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
      !g.vhsEffect &&
      !this.stampEnabled &&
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
    this.recordingTurbo = recording && mobileTurbo
    if (this.recordingTurbo) {
      // Free transient FBOs while mobile recording bypasses denoise/CAS
      this.releaseHistoryFbos()
      this.releaseCasFbo()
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

  /** Uploads a transparent overlay canvas (date / timecode / camcorder) using persistent texSubImage2D */
  uploadStamp(canvas: HTMLCanvasElement | null, enabled: boolean) {
    this.stampEnabled = enabled && Boolean(canvas)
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

  private runPostFromRaw(sourceTex: WebGLTexture, mirror: boolean, allowSplit: boolean) {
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

    const useLut = this.hasActiveLut ? 1 : 0
    const stampEnabled = this.stampEnabled ? 1 : 0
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

    const gc = this.gradeCache
    const gp = this.gradeProg

    // Time updates for animated grain or VHS jitter only
    if (g.grain > 0.005 || vhsInt === 1) {
      gl.uniform1f(gp.uTime, (performance.now() - this.startTime) / 1000)
    }

    if (!gc || gc.useLut !== useLut) gl.uniform1i(gp.uUseLut, useLut)
    if (!gc || gc.stampEnabled !== stampEnabled) gl.uniform1i(gp.uStampEnabled, stampEnabled)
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
    if (!gc || gc.vhsEffect !== vhsInt) gl.uniform1i(gp.uVhsEffect, vhsInt)

    this.gradeCache = {
      useLut,
      stampEnabled,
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
      vhsEffect: vhsInt,
    }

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
        denoisedTex = nextFbo.tex
      } else if (this.hasHistory) {
        denoisedTex = prevFbo.tex
      }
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

      // Run CAS + 3D LUT + Film Grade on stacked image without split divider
      this.runPostFromRaw(burstSrgbFbo.tex, this.quality.mirrorCapture, false)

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

    if (this.rawTex) gl.deleteTexture(this.rawTex)
    if (this.lutTex) gl.deleteTexture(this.lutTex)
    if (this.stampTex) gl.deleteTexture(this.stampTex)
    if (this.quadBuf) gl.deleteBuffer(this.quadBuf)
    if (this.quadVao) gl.deleteVertexArray(this.quadVao)

    this.deleteProgramBase(this.denoiseProg)
    this.deleteProgramBase(this.casProg)
    this.deleteProgramBase(this.halationExtractProg)
    this.deleteProgramBase(this.halationBlurProg)
    this.deleteProgramBase(this.burstProg)
    this.deleteProgramBase(this.linToSrgbProg)
    this.deleteProgramBase(this.gradeProg)

    this.activeVideo = null
    this.gl = null
  }
}
