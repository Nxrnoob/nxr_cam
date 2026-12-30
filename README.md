# nxr cam

Browser-native analog film camera with a live WebGL2 3D LUT pipeline, hardware-accelerated H.264/AAC MP4 recording (WebCodecs + `mediabunny`), procedural film stamps, scopes, and a non-destructive darkroom.

## Features
- **WebGL2 film pipeline:** Tetrahedral 3D LUT interpolation (identity round-trip 0/255), pre-LUT linear exposure/WB, linear-light halation with 16-px downsample, subtractive CMY saturation, B&W-aware dye-cloud grain, resolution-relative VHS Y/C and focus peaking, curved-glass barrel unwarp opening (`520ms`).
- **Truthful recording engine:** Single canvas path (WebCodecs H.264/AAC MP4 first for WhatsApp/iOS/Android sharing, same-canvas `MediaRecorder` fallback), per-frame worker acks, phase-accumulator cadence (`16`/`18`/`24fps`), shared A/V clock epoch with silence fill, `720p60` L3.2+ codec profiles.
- **Film stamps & scopes:** Quartz 7-segment LED date stamps, 5×7 ROM bitmap OSD (`DV`, `VHS`, `TC` with real `:FF` frames), KS-1870 `35mm` sprockets, live histogram/waveform/parade scopes (`renderForScope` pre-assist sampling).
- **Non-destructive darkroom:** Saves 8-bit pre-LUT originals (including composites for Double Exposure, ND drag, and Burst), live offscreen Re-Grade preview, Save-as-Copy preserving capture timestamp & EXIF, sequential contact sheet generator, File System Access folder auto-save.

## Commands
```bash
npm install
npm run dev
npm run check
npm run build
```
