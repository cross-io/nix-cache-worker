// The Nix snowflake, redrawn from the logomark geometry in https://github.com/NixOS/branding.
// "NixOS Logo" by Simon Frankau, Tim Cuthbertson, and Daniel Baker, licensed under CC BY 4.0
// (https://creativecommons.org/licenses/by/4.0/). Changes: written as inline SVG and animated.
//
// The branding guide asks for at least 24 px of height and a quarter of the height as clear space,
// for the flat white or black variant or the blue gradient, and for no rotation, mirroring, or crop.

const VIEW_BOX = "-36 -31.177 72 62.354";
const LAMBDA = "-19.5,7.794 -15.5,.866 2,31.177 -6,31.177 -10,24.249 -14,31.177 -18,31.177 -20,27.713 -14,17.321";
const ARMS = [0, 1, 2, 3, 4, 5];

/** The flat variant in the current text color. Each lambda sits in its own rotated group so it can move along its own axis. */
export function snowflake(className = ""): string {
  const arms = ARMS.map((arm) => `<g transform="rotate(${arm * 60})"><polygon style="--arm:${arm}" points="${LAMBDA}"/></g>`);
  return `<svg class="snowflake ${className}" viewBox="${VIEW_BOX}" fill="currentColor" aria-hidden="true">${arms.join("")}</svg>`;
}

function gradient(id: string, stops: string[]): string {
  const [start, middle, end] = stops;
  return `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="-20" y1="0" x2="-6" y2="24.249">`
    + `<stop stop-color="${start}"/><stop offset=".25" stop-color="${middle}"/><stop offset="1" stop-color="${end}"/></linearGradient>`;
}

/** The blue gradient variant as a data URL. */
export function snowflakeIcon(): string {
  const arms = ARMS.map((arm) => `<polygon transform="rotate(${arm * 60})" fill="url(#${arm % 2 ? "light" : "dark"})" points="${LAMBDA}"/>`);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-36 -36 72 72"><defs>${gradient("dark", ["#3e5993", "#4564a5", "#4d6fb7"])}${gradient("light", ["#6d9bbc", "#72a9cf", "#77b6e1"])}</defs>${arms.join("")}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
