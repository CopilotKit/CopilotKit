// The six blurred washes behind every CopilotKit surface. Copy verbatim into
// the demo's components folder and render it once, first, inside <body>.
// Fixed and non-interactive, so it never affects layout or hit-testing.
// Horizontal positions are the design system's px offsets at 1440px expressed
// as percentages, so the washes stay on screen at phone widths.

const WASHES = [
  { size: 446, left: "72%", top: 11, color: "rgba(255, 172, 77, 0.2)" },
  { size: 609, left: "93%", top: 625, color: "#C9C9DA" },
  { size: 609, left: "46.5%", top: -365, color: "#C9C9DA" },
  { size: 609, left: "35%", top: 702, color: "#F3F3FC" },
  { size: 446, left: "9%", top: 331, color: "rgba(255, 243, 136, 0.3)" },
  { size: 446, left: "-14%", top: 803, color: "rgba(255, 172, 77, 0.2)" },
] as const;

export function BlurBackdrop() {
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-0 overflow-hidden"
    >
      {WASHES.map((wash, index) => (
        <div
          key={index}
          style={{
            position: "absolute",
            width: wash.size,
            height: wash.size,
            left: wash.left,
            top: wash.top,
            borderRadius: "50%",
            background: wash.color,
            filter: "blur(103px)",
          }}
        />
      ))}
    </div>
  );
}
