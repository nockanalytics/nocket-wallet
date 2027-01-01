/**
 * Strict offline JSX `<svg>` QR code component powered by `uqr`.
 *
 * Zero network calls, zero `<img src="https://...">`, zero `dangerouslySetInnerHTML`,
 * explicit solid white background and 4-module quiet zone for dark-mode scan reliability.
 */

import { useMemo } from "react";
import { encode } from "uqr";

export interface QrCodeSvgProps {
  readonly value: string;
  readonly label: string;
  readonly sizePx?: number;
}

export const QR_QUIET_ZONE_MODULES = 4;

export function QrCodeSvg({ value, label, sizePx = 192 }: QrCodeSvgProps) {
  const matrix = useMemo(() => encode(value, { ecc: "M", border: QR_QUIET_ZONE_MODULES }), [value]);

  const rects: { readonly x: number; readonly y: number; readonly key: string }[] = [];
  for (let y = 0; y < matrix.size; y += 1) {
    const row = matrix.data[y];
    if (row === undefined) {
      continue;
    }
    for (let x = 0; x < matrix.size; x += 1) {
      if (row[x] === true) {
        rects.push({ x, y, key: `${x}-${y}` });
      }
    }
  }

  return (
    <svg
      role="img"
      aria-label={label}
      data-testid="receive-qr-svg"
      data-qr-size={matrix.size}
      width={sizePx}
      height={sizePx}
      viewBox={`0 0 ${matrix.size} ${matrix.size}`}
      shapeRendering="crispEdges"
      className="rounded-lg border border-neutral-800 bg-white"
    >
      <rect x={0} y={0} width={matrix.size} height={matrix.size} fill="#ffffff" />
      {rects.map((cell) => (
        <rect key={cell.key} x={cell.x} y={cell.y} width={1} height={1} fill="#0a0a0a" />
      ))}
    </svg>
  );
}
