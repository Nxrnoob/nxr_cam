Council Verdict

  Where the council agrees

  Do not do a true blank-sheet build.

  The right framing is not scratch vs contribute. It is:

  thin custom app on top of proven primitives vs fork a full existing app.

  For your case, the strongest answer is:

  Build your own focused app shell, but reuse the browser plumbing and filter foundations from existing OSS. Contribute back small reusable pieces later.

  Why:

  - Camera capture is already mature: getUserMedia() is widely available, but requires HTTPS/secure context. MDN (https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia)
  - Recording is mature enough: MediaRecorder has broad support. MDN (https://developer.mozilla.org/en-US/docs/Web/API/MediaRecorder)
  - Advanced per-frame pipelines are still uneven: MediaStreamTrackProcessor is still limited and not Baseline. MDN (https://developer.mozilla.org/en-US/docs/Web/API/MediaStreamTrackProcessor)

  So if you build “from scratch” around advanced APIs, you risk spending most of your time on browser edge cases instead of the fun part: filters and UX.

  Where the council clashes

  The only real disagreement was how heavy your base should be.

  openvideodev/openvideo

  - Better if you want a serious long-term processing/editing stack.
  - Worse if you just want a creative camera app; it is broader, heavier, and AGPL-oriented. GitHub (https://github.com/openvideodev/openvideo)

  contrastio/recorder

  - Better if you want a real app shell fast.
  - Worse because it is recorder-first and explicitly Chrome-only in its README. GitHub (https://github.com/contrastio/recorder)

  The peer review strongly pushed back on overcommitting to openvideo too early.

  Blind spots the council caught

  All five initial advisors missed three selection criteria that matter a lot:

  - Browser target fit: Chromium-only vs Safari/iOS support
  - Repo health: maintainer activity, issue velocity, bus factor
  - License fit: MIT/BSD is easier for remixing than AGPL if you want a low-friction FOSS base

  That changes the answer: choose architecture by capability fallbacks first, repo choice second.

  Recommendation

  Best path for you:

  1. Build a thin custom app.
  2. Use webrtc/samples as reference, not as the app base. GitHub (https://github.com/webrtc/samples)
  3. Borrow ideas or a small shell from contrastio/recorder only if you want to accelerate recording UX. GitHub (https://github.com/contrastio/recorder)
  4. Build your effects layer from reusable graphics pieces, not a giant app framework:
      - glfx.js for classic GPU-style image effects. GitHub (https://github.com/evanw/glfx.js)
      - mini-gl as another filter/effects foundation. GitHub (https://github.com/xdadda/mini-gl)
      - video-to-pixel-art as proof/ideas for stylized realtime rendering and export. GitHub (https://github.com/collidingScopes/video-to-pixel-art)

  So the practical answer is:

  Don’t contribute your whole vision into an existing project first.
  Don’t fork a huge project unless you want to inherit its scope.
  Build your own small FOSS app, but on reused primitives and references.

  Concrete approach

  Phase 1 MVP:

  - camera preview
  - take photo
  - record video
  - 3-5 filters only: ASCII, VHS/old-cam, sepia/noise, scanlines, LUT preset
  - export photo/video locally

  Architecture:

  - getUserMedia + MediaRecorder
  - canvas/WebGL filter pipeline
  - progressive enhancement:
      - baseline path: canvas/WebGL
      - advanced path: newer frame APIs only when supported

  Good repo strategy:

  - keep your app standalone
  - upstream generic pieces later:
      - filter shaders
      - LUT utilities
      - ASCII renderer
      - browser fixes

  Existing projects and how they’re better

  - webrtc/samples: best canonical reference, not product UX. GitHub (https://github.com/webrtc/samples)
  - contrastio/recorder: better starting shell for recording workflows, but weak fit for creative filter-first camera work and Chrome-only. GitHub (https://github.com/contrastio/recorder)
  - video-to-pixel-art: better proof that stylized realtime webcam/video works in-browser, but too narrow as a full base. GitHub (https://github.com/collidingScopes/video-to-pixel-art)
  - glfx.js: better as a reusable effects engine than writing shader plumbing yourself. GitHub (https://github.com/evanw/glfx.js)
  - openvideo: better only if you want to grow into a bigger editor/compositor, not a lean camera app. GitHub (https://github.com/openvideodev/openvideo)

  If you want, I can turn this into a concrete build plan next: stack, repo structure, MVP features, and which existing projects to borrow from in week 1.
