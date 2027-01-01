import { encode } from "uqr";

/** Quiet zone in modules on every side, as the QR specification asks. */
const QUIET_ZONE = 4;

/** A QR code drawn locally as one SVG path, dark on light. No canvas, no image service. */
export function QrCodeSvg({
  value,
  label,
  className,
  // A screen is never smudged or torn, so the lowest error correction buys the largest modules.
  ecc = "L",
}: {
  value: string;
  label: string;
  className?: string;
  ecc?: "L" | "M" | "Q" | "H";
}) {
  const { data, size } = encode(value, { ecc, border: QUIET_ZONE });
  let path = "";
  data.forEach((row, y) => {
    for (let x = 0; x < row.length; x += 1) {
      if (!row[x]) continue;
      let run = 1;
      while (row[x + run]) run += 1;
      path += `M${x} ${y}h${run}v1h-${run}z`;
      x += run;
    }
  });
  return (
    <svg
      data-testid="qr-code"
      data-qr-value={value}
      role="img"
      aria-label={label}
      viewBox={`0 0 ${size} ${size}`}
      shapeRendering="crispEdges"
      className={className}
    >
      <rect width={size} height={size} fill="#ffffff" />
      <path d={path} fill="#000000" />
    </svg>
  );
}
