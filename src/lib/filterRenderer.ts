const vertexShaderSource = `#version 300 es
  in vec2 a_position;
  in vec2 a_texCoord;
  out vec2 v_texCoord;

  void main() {
    gl_Position = vec4(a_position, 0.0, 1.0);
    v_texCoord = a_texCoord;
  }
`

const fragmentShaderSource = `#version 300 es
  precision highp float;

  in vec2 v_texCoord;
  out vec4 fragColor;

  uniform sampler2D u_image;
  uniform int u_filter;
  uniform float u_time;
  uniform vec2 u_resolution;

  // Hash function for noise
  float hash(vec2 p) {
    return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453);
  }

  float noise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);

    float a = hash(i);
    float b = hash(i + vec2(1.0, 0.0));
    float c = hash(i + vec2(0.0, 1.0));
    float d = hash(i + vec2(1.0, 1.0));

    return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
  }

  vec3 applyVHS(vec3 color, vec2 uv) {
    // Chromatic aberration
    float aberration = 0.003;
    float r = texture(u_image, vec2(uv.x + aberration, uv.y)).r;
    float g = texture(u_image, uv).g;
    float b = texture(u_image, vec2(uv.x - aberration, uv.y)).b;
    color = vec3(r, g, b);

    // Scanlines
    float scanline = sin(uv.y * u_resolution.y * 3.14159) * 0.08;
    color -= scanline;

    // VHS tracking lines
    float tracking = step(0.97, fract(uv.y * 8.0 + u_time * 0.5));
    color += tracking * 0.15;

    // Slight color shift toward warm
    color = color * vec3(1.1, 0.95, 0.9);

    // VHS noise
    float n = noise(uv * 200.0 + u_time * 10.0) * 0.04;
    color += n - 0.02;

    // Vignette
    vec2 center = uv - 0.5;
    float vignette = 1.0 - dot(center, center) * 1.2;
    color *= vignette;

    // Slight brightness boost
    color = pow(color, vec3(0.95));

    return clamp(color, 0.0, 1.0);
  }

  vec3 applySepia(vec3 color) {
    float gray = dot(color, vec3(0.299, 0.587, 0.114));

    // Warm sepia tones
    vec3 sepiaColor = vec3(
      pow(gray, 0.9) * 1.2,
      pow(gray, 1.0) * 0.9,
      pow(gray, 1.1) * 0.6
    );

    // Subtle warm overlay
    sepiaColor = mix(sepiaColor, sepiaColor * vec3(1.15, 1.0, 0.85), 0.3);

    // Slight vignette
    vec2 uv = gl_FragCoord.xy / u_resolution;
    vec2 center = uv - 0.5;
    float vignette = 1.0 - dot(center, center) * 0.8;
    sepiaColor *= vignette;

    return clamp(sepiaColor, 0.0, 1.0);
  }

  vec3 applyHiContrastBW(vec3 color) {
    float gray = dot(color, vec3(0.299, 0.587, 0.114));

    // Increase contrast
    gray = (gray - 0.5) * 1.8 + 0.5;

    // Slight threshold for dramatic effect
    float threshold = 0.02;
    float grain = noise(gl_FragCoord.xy * 0.5) * threshold;
    gray += grain - threshold * 0.5;

    return vec3(clamp(gray, 0.0, 1.0));
  }

  vec3 applyNoiseGrain(vec3 color, vec2 uv) {
    // Desaturate slightly
    float gray = dot(color, vec3(0.299, 0.587, 0.114));
    color = mix(color, vec3(gray), 0.2);

    // Film grain
    float grain = noise(uv * 500.0 + u_time * 5.0);
    grain = (grain - 0.5) * 0.12;
    color += grain;

    // Slight contrast boost
    color = (color - 0.5) * 1.15 + 0.5;

    // Warm tint
    color *= vec3(1.05, 1.0, 0.95);

    // Subtle vignette
    vec2 center = uv - 0.5;
    float vignette = 1.0 - dot(center, center) * 0.6;
    color *= vignette;

    return clamp(color, 0.0, 1.0);
  }

  void main() {
    vec2 uv = v_texCoord;
    vec3 color = texture(u_image, uv).rgb;

    if (u_filter == 0) {
      // Original - passthrough
      fragColor = vec4(color, 1.0);
    } else if (u_filter == 1) {
      // VHS/Retro
      fragColor = vec4(applyVHS(color, uv), 1.0);
    } else if (u_filter == 2) {
      // Sepia Warm
      fragColor = vec4(applySepia(color), 1.0);
    } else if (u_filter == 3) {
      // Hi-Contrast B&W
      fragColor = vec4(applyHiContrastBW(color), 1.0);
    } else if (u_filter == 4) {
      // Noise/Grain
      fragColor = vec4(applyNoiseGrain(color, uv), 1.0);
    } else {
      fragColor = vec4(color, 1.0);
    }
  }
`

export type FilterType = 'original' | 'vhs' | 'sepia' | 'hicontrast' | 'noise'

const FILTER_MAP: Record<FilterType, number> = {
  original: 0,
  vhs: 1,
  sepia: 2,
  hicontrast: 3,
  noise: 4,
}

const FILTER_NAMES: FilterType[] = ['original', 'vhs', 'sepia', 'hicontrast', 'noise']

export class FilterRenderer {
  private canvas: HTMLCanvasElement
  private gl: WebGL2RenderingContext | null = null
  private program: WebGLProgram | null = null
  private positionBuffer: WebGLBuffer | null = null
  private texCoordBuffer: WebGLBuffer | null = null
  private texture: WebGLTexture | null = null
  private uFilterLocation: WebGLUniformLocation | null = null
  private uTimeLocation: WebGLUniformLocation | null = null
  private uResolutionLocation: WebGLUniformLocation | null = null
  private currentFilter: FilterType = 'original'
  private animationId: number | null = null
  private startTime: number = 0

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas
    this.init()
  }

  private init() {
    const gl = this.canvas.getContext('webgl2', { preserveDrawingBuffer: true, alpha: false })
    if (!gl) {
      console.warn('[FilterRenderer] WebGL2 not available, falling back to no-filter mode')
      return
    }
    this.gl = gl

    const vertexShader = this.createShader(gl.VERTEX_SHADER, vertexShaderSource)
    const fragmentShader = this.createShader(gl.FRAGMENT_SHADER, fragmentShaderSource)
    if (!vertexShader || !fragmentShader) return

    const program = gl.createProgram()
    if (!program) return

    gl.attachShader(program, vertexShader)
    gl.attachShader(program, fragmentShader)
    gl.linkProgram(program)

    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      console.error('[FilterRenderer] Program link failed:', gl.getProgramInfoLog(program))
      return
    }

    this.program = program

    // Set up geometry buffers
    const positions = new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1])
    const texCoords = new Float32Array([0, 1, 1, 1, 0, 0, 1, 0])

    this.positionBuffer = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, this.positionBuffer)
    gl.bufferData(gl.ARRAY_BUFFER, positions, gl.STATIC_DRAW)

    this.texCoordBuffer = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, this.texCoordBuffer)
    gl.bufferData(gl.ARRAY_BUFFER, texCoords, gl.STATIC_DRAW)

    // Create texture
    this.texture = gl.createTexture()

    // Get uniform locations
    this.uFilterLocation = gl.getUniformLocation(program, 'u_filter')
    this.uTimeLocation = gl.getUniformLocation(program, 'u_time')
    this.uResolutionLocation = gl.getUniformLocation(program, 'u_resolution')

    this.startTime = performance.now()
  }

  private createShader(type: number, source: string): WebGLShader | null {
    if (!this.gl) return null
    const shader = this.gl.createShader(type)
    if (!shader) return null

    this.gl.shaderSource(shader, source)
    this.gl.compileShader(shader)

    if (!this.gl.getShaderParameter(shader, this.gl.COMPILE_STATUS)) {
      console.error('[FilterRenderer] Shader compile failed:', this.gl.getShaderInfoLog(shader))
      this.gl.deleteShader(shader)
      return null
    }

    return shader
  }

  setFilter(filter: FilterType) {
    this.currentFilter = filter
  }

  getFilter(): FilterType {
    return this.currentFilter
  }

  getAvailableFilters(): FilterType[] {
    return [...FILTER_NAMES]
  }

  renderFrame(video: HTMLVideoElement) {
    if (!this.gl || !this.program || !video.readyState) return

    const gl = this.gl
    const width = video.videoWidth
    const height = video.videoHeight

    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width
      this.canvas.height = height
    }

    gl.viewport(0, 0, width, height)

    // Upload video frame to texture
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.texture)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)

    gl.useProgram(this.program)

    // Bind position attribute
    const posLoc = gl.getAttribLocation(this.program, 'a_position')
    gl.bindBuffer(gl.ARRAY_BUFFER, this.positionBuffer)
    gl.enableVertexAttribArray(posLoc)
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0)

    // Bind texcoord attribute
    const texLoc = gl.getAttribLocation(this.program, 'a_texCoord')
    gl.bindBuffer(gl.ARRAY_BUFFER, this.texCoordBuffer)
    gl.enableVertexAttribArray(texLoc)
    gl.vertexAttribPointer(texLoc, 2, gl.FLOAT, false, 0, 0)

    // Set uniforms
    gl.uniform1i(gl.getUniformLocation(this.program!, 'u_image'), 0)
    gl.uniform1i(this.uFilterLocation, FILTER_MAP[this.currentFilter])
    gl.uniform1f(this.uTimeLocation, (performance.now() - this.startTime) / 1000)
    gl.uniform2f(this.uResolutionLocation, width, height)

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
  }

  startRenderLoop(video: HTMLVideoElement) {
    if (!this.gl) return

    const render = () => {
      this.renderFrame(video)
      this.animationId = requestAnimationFrame(render)
    }
    this.animationId = requestAnimationFrame(render)
  }

  stopRenderLoop() {
    if (this.animationId !== null) {
      cancelAnimationFrame(this.animationId)
      this.animationId = null
    }
  }

  // Capture the current filtered frame as a blob
  async captureFrame(mimeType = 'image/jpeg', quality = 0.92): Promise<Blob | null> {
    if (!this.gl) return null

    // Force a render of the current frame
    const video = this.canvas // we need the video source separately
    // The canvas already has the rendered frame due to preserveDrawingBuffer: true

    return new Promise((resolve) => {
      this.canvas.toBlob(
        (blob) => resolve(blob),
        mimeType,
        quality
      )
    })
  }

  getCanvas(): HTMLCanvasElement {
    return this.canvas
  }

  isSupported(): boolean {
    return this.gl !== null
  }

  destroy() {
    this.stopRenderLoop()
    if (this.gl && this.texture) {
      this.gl.deleteTexture(this.texture)
    }
    if (this.gl && this.program) {
      this.gl.deleteProgram(this.program)
    }
    if (this.gl && this.positionBuffer) {
      this.gl.deleteBuffer(this.positionBuffer)
    }
    if (this.gl && this.texCoordBuffer) {
      this.gl.deleteBuffer(this.texCoordBuffer)
    }
  }
}
