// The soft lime and aqua glows behind every surface, as on copilotkit.ai.
// Copy verbatim into the demo's components folder and render it once, first,
// inside <body>. Fixed and non-interactive, so it never affects layout or
// hit-testing. Centres are percentages of the window, so the glows stay on
// screen at phone widths; the radius follows the window width, within limits.

const LIME = "196 246 111";
const AQUA = "111 230 246";

const GLOWS = [
  { rgb: LIME, x: "12%", y: "78%" },
  { rgb: AQUA, x: "86%", y: "18%" },
  { rgb: LIME, x: "96%", y: "112%" },
] as const;

export function BlurBackdrop() {
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-0 overflow-hidden"
    >
      {GLOWS.map((glow, index) => (
        <div
          key={index}
          style={{
            position: "absolute",
            left: glow.x,
            top: glow.y,
            width: "clamp(640px, 75vw, 1080px)",
            aspectRatio: "1",
            transform: "translate(-50%, -50%)",
            borderRadius: "50%",
            background: `radial-gradient(closest-side, rgb(${glow.rgb} / 0.14), rgb(${glow.rgb} / 0.09) 35%, rgb(${glow.rgb} / 0.04) 62%, rgb(${glow.rgb} / 0.01) 84%, rgb(${glow.rgb} / 0))`,
          }}
        />
      ))}
    </div>
  );
}
