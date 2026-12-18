/**
 * Circular Kawaii Mascot Medallion Badge Illustrations
 * Single source of truth for both React (AvatarView.tsx) and DOM (avatars.ts).
 */

export type AvatarSvgTag =
  | "g"
  | "path"
  | "circle"
  | "rect"
  | "ellipse"
  | "line"
  | "polygon";

export interface AvatarSvgNode {
  tag: AvatarSvgTag;
  attrs: Record<string, string>;
  children?: AvatarSvgNode[];
}

export interface AvatarGradientStop {
  offset: string;
  color: string;
  opacity?: string;
}

export interface AvatarIllustrationPalette {
  bgLight: string;
  bgMid: string;
  bgDeep: string;
  outfit: string;
  outfitTrim: string;
  ink: string;
  visor: string;
  accent: string;
  accentDeep: string;
  cheek: string;
  sparkle: string;
}

export interface AvatarBadgeSpec {
  uid: string;
  baseFill: string;
  palette: AvatarIllustrationPalette;
  clipId: string;
  bgGradId: string;
  glowGradId: string;
  bodyGradId: string;
  creamGradId: string;
  accentGradId: string;
  bgNodes: AvatarSvgNode[];
  characterNodes: AvatarSvgNode[];
  rimNode: AvatarSvgNode;
}

export const PRESET_AVATAR_PALETTES: Record<string, AvatarIllustrationPalette> = {
  black: {
    bgLight: "#CBD3F4",
    bgMid: "#616C96",
    bgDeep: "#252B45",
    outfit: "#1E233A",
    outfitTrim: "#535F8A",
    ink: "#171B2E",
    visor: "#232842",
    accent: "#FFD86B",
    accentDeep: "#E6A52E",
    cheek: "#FF8FA8",
    sparkle: "#FFFDF5",
  },
  brown: {
    bgLight: "#FDE3AE",
    bgMid: "#DF9454",
    bgDeep: "#9E542E",
    outfit: "#6D3A24",
    outfitTrim: "#F4C28C",
    ink: "#4E2918",
    visor: "#3B2218",
    accent: "#FFD666",
    accentDeep: "#DF9228",
    cheek: "#FF8FA8",
    sparkle: "#FFFDF5",
  },
  red: {
    bgLight: "#FFC8BC",
    bgMid: "#F3626F",
    bgDeep: "#B6203B",
    outfit: "#7A192E",
    outfitTrim: "#FFA8B4",
    ink: "#541323",
    visor: "#3B1524",
    accent: "#FFE06E",
    accentDeep: "#E39B24",
    cheek: "#FF8FA8",
    sparkle: "#FFFDF5",
  },
  orange: {
    bgLight: "#FFE3A6",
    bgMid: "#FF9447",
    bgDeep: "#D84E18",
    outfit: "#913314",
    outfitTrim: "#FFD1A3",
    ink: "#5E2212",
    visor: "#3D1D14",
    accent: "#FFF08A",
    accentDeep: "#E39A1E",
    cheek: "#FF8FA8",
    sparkle: "#FFFDF5",
  },
  yellow: {
    bgLight: "#FFF4BE",
    bgMid: "#FFC750",
    bgDeep: "#E48B1C",
    outfit: "#24666E",
    outfitTrim: "#68B5BD",
    ink: "#4F3316",
    visor: "#28313D",
    accent: "#FFF29E",
    accentDeep: "#E59819",
    cheek: "#FF8FA8",
    sparkle: "#FFFDF5",
  },
  green: {
    bgLight: "#CAF5B9",
    bgMid: "#5DC989",
    bgDeep: "#2D8A5A",
    outfit: "#225A3F",
    outfitTrim: "#87D9A7",
    ink: "#1A422F",
    visor: "#1B3B2E",
    accent: "#FCE277",
    accentDeep: "#DF9E24",
    cheek: "#FF8FA8",
    sparkle: "#FFFDF5",
  },
  cyan: {
    bgLight: "#BDF9F2",
    bgMid: "#3FD3C3",
    bgDeep: "#1B8A89",
    outfit: "#195B64",
    outfitTrim: "#7CE6DE",
    ink: "#143F47",
    visor: "#183740",
    accent: "#FFE37A",
    accentDeep: "#DFA028",
    cheek: "#FF8FA8",
    sparkle: "#FFFDF5",
  },
  blue: {
    bgLight: "#BBEAFF",
    bgMid: "#5AA9FF",
    bgDeep: "#2D5FC6",
    outfit: "#25488E",
    outfitTrim: "#99D1FF",
    ink: "#1C346B",
    visor: "#1E305C",
    accent: "#B8F2FF",
    accentDeep: "#4BA8F0",
    cheek: "#FF8FA8",
    sparkle: "#FFFDF5",
  },
  violet: {
    bgLight: "#FFB8DD",
    bgMid: "#AF8AF9",
    bgDeep: "#6956DF",
    outfit: "#563B91",
    outfitTrim: "#C5AEFF",
    ink: "#3E286B",
    visor: "#2B214D",
    accent: "#FFD466",
    accentDeep: "#E59829",
    cheek: "#FF8FA8",
    sparkle: "#FFFDF5",
  },
  magenta: {
    bgLight: "#FFC5E0",
    bgMid: "#EE6DAA",
    bgDeep: "#A72466",
    outfit: "#6B1B46",
    outfitTrim: "#FFA8D2",
    ink: "#4E1334",
    visor: "#3B152C",
    accent: "#FFDB6E",
    accentDeep: "#E29B26",
    cheek: "#FF8FA8",
    sparkle: "#FFFDF5",
  },
  gray: {
    bgLight: "#E4EBFA",
    bgMid: "#94A4C8",
    bgDeep: "#4F5D8A",
    outfit: "#354063",
    outfitTrim: "#B5C3E3",
    ink: "#242C47",
    visor: "#232B47",
    accent: "#9CE6FF",
    accentDeep: "#529CE0",
    cheek: "#FF8FA8",
    sparkle: "#FFFDF5",
  },
};

function clampUnit(n: number): number {
  return Math.max(0, Math.min(1, n));
}

function normalizeHex(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  const short = /^#([0-9a-f]{3})$/i.exec(s);
  if (short) {
    const [r, g, b] = short[1].toLowerCase().split("");
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  const full = /^#([0-9a-f]{6})$/i.exec(s);
  return full ? `#${full[1].toLowerCase()}` : null;
}

function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function rgbToHex(r: number, g: number, b: number): string {
  const toByte = (v: number) =>
    Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0");
  return `#${toByte(r)}${toByte(g)}${toByte(b)}`;
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return [h * 60, s, l];
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const hn = (((h % 360) + 360) % 360) / 360;
  const sn = clampUnit(s);
  const ln = clampUnit(l);
  if (sn === 0) {
    const v = Math.round(ln * 255);
    return [v, v, v];
  }
  const q = ln < 0.5 ? ln * (1 + sn) : ln + sn - ln * sn;
  const p = 2 * ln - q;
  const hue2rgb = (t: number) => {
    let x = t;
    if (x < 0) x += 1;
    if (x > 1) x -= 1;
    if (x < 1 / 6) return p + (q - p) * 6 * x;
    if (x < 1 / 2) return q;
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
    return p;
  };
  return [
    Math.round(hue2rgb(hn + 1 / 3) * 255),
    Math.round(hue2rgb(hn) * 255),
    Math.round(hue2rgb(hn - 1 / 3) * 255),
  ];
}

function hslHex(h: number, s: number, l: number): string {
  const [r, g, b] = hslToRgb(h, s, l);
  return rgbToHex(r, g, b);
}

export function resolveAvatarIllustrationPalette(
  colorKey = "black",
  customColor?: string | null,
  fallbackHex = "#616c96"
): AvatarIllustrationPalette {
  const customHex = normalizeHex(customColor) || normalizeHex(colorKey);
  if (!customHex && PRESET_AVATAR_PALETTES[colorKey]) {
    return PRESET_AVATAR_PALETTES[colorKey];
  }

  const sourceHex = customHex || normalizeHex(fallbackHex) || "#616c96";
  const [r, g, b] = hexToRgb(sourceHex);
  const [h, s, l] = rgbToHsl(r, g, b);
  const effectiveS = s < 0.08 ? 0.14 : s;

  const bgLight = hslHex(h - 14, Math.max(0.28, Math.min(0.9, effectiveS * 0.85)), 0.86);
  const bgMid = hslHex(h, Math.max(0.18, Math.min(0.88, effectiveS)), Math.max(0.42, Math.min(0.68, l)));
  const bgDeep = hslHex(h + 12, Math.max(0.22, Math.min(0.86, effectiveS * 0.92)), 0.35);
  const outfit = hslHex(h + 10, Math.max(0.24, Math.min(0.75, effectiveS * 0.8)), 0.26);
  const outfitTrim = hslHex(h - 6, Math.max(0.26, Math.min(0.82, effectiveS * 0.78)), 0.72);
  const ink = hslHex(h + 12, Math.max(0.24, Math.min(0.65, effectiveS * 0.7)), 0.19);
  const visor = hslHex(h + 8, Math.max(0.24, Math.min(0.62, effectiveS * 0.68)), 0.2);

  return {
    bgLight,
    bgMid,
    bgDeep,
    outfit,
    outfitTrim,
    ink,
    visor,
    accent: "#FFD666",
    accentDeep: "#E19A24",
    cheek: "#FF8FA8",
    sparkle: "#FFFDF5",
  };
}

// ---------- Reusable SVG Node Primitives ----------

function node(
  tag: AvatarSvgTag,
  attrs: Record<string, string>,
  children?: AvatarSvgNode[]
): AvatarSvgNode {
  return children && children.length > 0 ? { tag, attrs, children } : { tag, attrs };
}

function sparkle4(
  cx: number,
  cy: number,
  r: number,
  fill: string,
  opacity = "0.95",
  stroke?: string,
  strokeWidth = "0"
): AvatarSvgNode {
  const inner = r * 0.3;
  const d = [
    `M${cx} ${cy - r}`,
    `Q${cx + inner * 0.65} ${cy - inner * 0.65} ${cx + r} ${cy}`,
    `Q${cx + inner * 0.65} ${cy + inner * 0.65} ${cx} ${cy + r}`,
    `Q${cx - inner * 0.65} ${cy + inner * 0.65} ${cx - r} ${cy}`,
    `Q${cx - inner * 0.65} ${cy - inner * 0.65} ${cx} ${cy - r}Z`,
  ].join("");
  const attrs: Record<string, string> = {
    d,
    fill,
    "fill-opacity": opacity,
  };
  if (stroke && Number(strokeWidth) > 0) {
    attrs.stroke = stroke;
    attrs["stroke-width"] = strokeWidth;
    attrs["stroke-linejoin"] = "round";
  }
  return node("path", attrs);
}

function bokehDot(cx: number, cy: number, r: number, fill: string, opacity: string): AvatarSvgNode {
  return node("circle", {
    cx: String(cx),
    cy: String(cy),
    r: String(r),
    fill,
    "fill-opacity": opacity,
  });
}

function curvedShoulders(
  palette: AvatarIllustrationPalette,
  options: {
    topY?: number;
    leftX?: number;
    rightX?: number;
    vNeck?: boolean;
    collarInner?: string;
    buttonColor?: string;
  } = {}
): AvatarSvgNode[] {
  const topY = options.topY ?? 90;
  const leftX = options.leftX ?? 20;
  const rightX = options.rightX ?? 108;
  const midX = 64;
  const nodes: AvatarSvgNode[] = [];

  nodes.push(
    node("path", {
      d: `M${leftX} 132C${leftX + 1} ${topY + 8} ${leftX + 14} ${topY} ${midX - 18} ${topY}H${midX + 18}C${rightX - 14} ${topY} ${rightX - 1} ${topY + 8} ${rightX} 132Z`,
      fill: palette.outfit,
      stroke: palette.ink,
      "stroke-width": "3.2",
      "stroke-linejoin": "round",
    })
  );

  // Subtle curved shoulder highlight arc
  nodes.push(
    node("path", {
      d: `M${leftX + 10} ${topY + 12}C${leftX + 18} ${topY + 4} ${midX - 14} ${topY + 4} ${midX - 8} ${topY + 4}`,
      fill: "none",
      stroke: palette.outfitTrim,
      "stroke-width": "2.4",
      "stroke-linecap": "round",
      "stroke-opacity": "0.55",
    })
  );

  if (options.vNeck) {
    nodes.push(
      node("path", {
        d: `M${midX - 15} ${topY - 1}L${midX} ${topY + 16}L${midX + 15} ${topY - 1}Z`,
        fill: options.collarInner ?? "#FFFFFF",
        stroke: palette.ink,
        "stroke-width": "2.6",
        "stroke-linejoin": "round",
      })
    );
  }

  if (options.buttonColor) {
    nodes.push(
      node("circle", {
        cx: String(midX),
        cy: String(topY + 15),
        r: "5",
        fill: options.buttonColor,
        stroke: palette.ink,
        "stroke-width": "2.2",
      })
    );
  }

  return nodes;
}

function visorFace(
  palette: AvatarIllustrationPalette,
  options: {
    x?: number;
    y?: number;
    w?: number;
    h?: number;
    rx?: number;
    eyes?: "pill" | "happy" | "focused";
  } = {}
): AvatarSvgNode[] {
  const x = options.x ?? 38;
  const y = options.y ?? 42;
  const w = options.w ?? 52;
  const h = options.h ?? 33;
  const rx = options.rx ?? 16;
  const eyes = options.eyes ?? "pill";
  const cx = x + w / 2;
  const cy = y + h / 2;

  const nodes: AvatarSvgNode[] = [
    // Visor glass base
    node("rect", {
      x: String(x),
      y: String(y),
      width: String(w),
      height: String(h),
      rx: String(rx),
      fill: palette.visor,
      stroke: palette.ink,
      "stroke-width": "2.6",
    }),
    // Soft diagonal glass sheen
    node("path", {
      d: `M${x + 8} ${y + 4.5}Q${x + 17} ${y + 3} ${x + 26} ${y + 4.5}`,
      fill: "none",
      stroke: "#FFFFFF",
      "stroke-width": "2.2",
      "stroke-linecap": "round",
      "stroke-opacity": "0.28",
    }),
    // Soft rosy cheeks inside visor
    node("ellipse", {
      cx: String(cx - 14.5),
      cy: String(cy + 6),
      rx: "4.4",
      ry: "2.6",
      fill: palette.cheek,
      "fill-opacity": "0.62",
    }),
    node("ellipse", {
      cx: String(cx + 14.5),
      cy: String(cy + 6),
      rx: "4.4",
      ry: "2.6",
      fill: palette.cheek,
      "fill-opacity": "0.62",
    }),
  ];

  if (eyes === "happy") {
    nodes.push(
      node("path", {
        d: `M${cx - 15.5} ${cy - 0.5}Q${cx - 11.5} ${cy - 6.5} ${cx - 7.5} ${cy - 0.5}`,
        fill: "none",
        stroke: "#FFFFFF",
        "stroke-width": "3",
        "stroke-linecap": "round",
      }),
      node("path", {
        d: `M${cx + 7.5} ${cy - 0.5}Q${cx + 11.5} ${cy - 6.5} ${cx + 15.5} ${cy - 0.5}`,
        fill: "none",
        stroke: "#FFFFFF",
        "stroke-width": "3",
        "stroke-linecap": "round",
      })
    );
  } else if (eyes === "focused") {
    nodes.push(
      node("circle", { cx: String(cx - 11.5), cy: String(cy - 2), r: "4", fill: "#FFFFFF" }),
      node("circle", { cx: String(cx + 11.5), cy: String(cy - 2), r: "4", fill: "#FFFFFF" }),
      node("circle", { cx: String(cx - 12.8), cy: String(cy - 3.3), r: "1.4", fill: palette.visor }),
      node("circle", { cx: String(cx + 10.2), cy: String(cy - 3.3), r: "1.4", fill: palette.visor })
    );
  } else {
    // Glowing upright pill eyes
    nodes.push(
      node("rect", {
        x: String(cx - 14.5),
        y: String(cy - 7),
        width: "5.8",
        height: "10",
        rx: "2.9",
        fill: "#FFFFFF",
      }),
      node("rect", {
        x: String(cx + 8.7),
        y: String(cy - 7),
        width: "5.8",
        height: "10",
        rx: "2.9",
        fill: "#FFFFFF",
      })
    );
  }

  // Cute smile
  nodes.push(
    node("path", {
      d: `M${cx - 4.2} ${cy + 5.5}Q${cx} ${cy + 9.8} ${cx + 4.2} ${cy + 5.5}`,
      fill: "none",
      stroke: "#FFFFFF",
      "stroke-width": "2.4",
      "stroke-linecap": "round",
    })
  );

  return nodes;
}

function organicFace(
  palette: AvatarIllustrationPalette,
  options: {
    cx?: number;
    cy?: number;
    eyeSpread?: number;
    kind?: "dot" | "happy" | "star" | "cat";
    glasses?: boolean;
  } = {}
): AvatarSvgNode[] {
  const cx = options.cx ?? 64;
  const cy = options.cy ?? 58;
  const spread = options.eyeSpread ?? 12.5;
  const kind = options.kind ?? "dot";

  const nodes: AvatarSvgNode[] = [
    node("ellipse", {
      cx: String(cx - spread - 4.5),
      cy: String(cy + 6.5),
      rx: "4.6",
      ry: "2.7",
      fill: palette.cheek,
      "fill-opacity": "0.68",
    }),
    node("ellipse", {
      cx: String(cx + spread + 4.5),
      cy: String(cy + 6.5),
      rx: "4.6",
      ry: "2.7",
      fill: palette.cheek,
      "fill-opacity": "0.68",
    }),
  ];

  if (kind === "happy") {
    nodes.push(
      node("path", {
        d: `M${cx - spread - 4.2} ${cy + 0.5}Q${cx - spread} ${cy - 5.2} ${cx - spread + 4.2} ${cy + 0.5}`,
        fill: "none",
        stroke: palette.ink,
        "stroke-width": "2.8",
        "stroke-linecap": "round",
      }),
      node("path", {
        d: `M${cx + spread - 4.2} ${cy + 0.5}Q${cx + spread} ${cy - 5.2} ${cx + spread + 4.2} ${cy + 0.5}`,
        fill: "none",
        stroke: palette.ink,
        "stroke-width": "2.8",
        "stroke-linecap": "round",
      })
    );
  } else if (kind === "star") {
    nodes.push(
      node("circle", { cx: String(cx - spread), cy: String(cy - 1.5), r: "4.1", fill: palette.ink }),
      node("circle", { cx: String(cx - spread - 1.3), cy: String(cy - 3), r: "1.4", fill: "#FFFFFF" }),
      sparkle4(cx + spread, cy - 1.5, 6.2, palette.ink, "1")
    );
  } else {
    nodes.push(
      node("circle", { cx: String(cx - spread), cy: String(cy - 1.5), r: "4", fill: palette.ink }),
      node("circle", { cx: String(cx - spread - 1.3), cy: String(cy - 3), r: "1.4", fill: "#FFFFFF" }),
      node("circle", { cx: String(cx + spread), cy: String(cy - 1.5), r: "4", fill: palette.ink }),
      node("circle", { cx: String(cx + spread - 1.3), cy: String(cy - 3), r: "1.4", fill: "#FFFFFF" })
    );
  }

  if (options.glasses) {
    nodes.push(
      node("circle", {
        cx: String(cx - spread),
        cy: String(cy - 1),
        r: "8.8",
        fill: "#FFFFFF",
        "fill-opacity": "0.18",
        stroke: palette.ink,
        "stroke-width": "2.3",
      }),
      node("circle", {
        cx: String(cx + spread),
        cy: String(cy - 1),
        r: "8.8",
        fill: "#FFFFFF",
        "fill-opacity": "0.18",
        stroke: palette.ink,
        "stroke-width": "2.3",
      }),
      node("path", {
        d: `M${cx - spread + 8.8} ${cy - 1.5}Q${cx} ${cy - 3.5} ${cx + spread - 8.8} ${cy - 1.5}`,
        fill: "none",
        stroke: palette.ink,
        "stroke-width": "2.3",
        "stroke-linecap": "round",
      })
    );
  }

  if (kind === "cat") {
    nodes.push(
      node("path", {
        d: `M${cx - 5.5} ${cy + 5.5}Q${cx - 2.7} ${cy + 9} ${cx} ${cy + 5.8}Q${cx + 2.7} ${cy + 9} ${cx + 5.5} ${cy + 5.5}`,
        fill: "none",
        stroke: palette.ink,
        "stroke-width": "2.3",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      })
    );
  } else {
    nodes.push(
      node("path", {
        d: `M${cx - 4.4} ${cy + 5.5}Q${cx} ${cy + 10} ${cx + 4.4} ${cy + 5.5}`,
        fill: "none",
        stroke: palette.ink,
        "stroke-width": "2.5",
        "stroke-linecap": "round",
      })
    );
  }

  return nodes;
}

// ---------- 13 Distinct Character Builders ----------

type CharacterBuilder = (
  p: AvatarIllustrationPalette,
  ids: { bodyGradId: string; creamGradId: string; accentGradId: string }
) => { extraBg?: AvatarSvgNode[]; character: AvatarSvgNode[] };

const buildBlobMegaphone: CharacterBuilder = (p, ids) => ({
  character: [
    ...curvedShoulders(p, { topY: 90, leftX: 21, rightX: 107 }),
    // Plump space-helmet head
    node("rect", {
      x: "30",
      y: "26",
      width: "68",
      height: "64",
      rx: "33",
      fill: `url(#${ids.bodyGradId})`,
      stroke: p.ink,
      "stroke-width": "3.2",
    }),
    // Soft glossy helmet highlight
    node("path", {
      d: "M42 35Q53 30 65 32",
      fill: "none",
      stroke: "#FFFFFF",
      "stroke-width": "3",
      "stroke-linecap": "round",
      "stroke-opacity": "0.9",
    }),
    ...visorFace(p, { x: 39, y: 44, w: 50, h: 33, rx: 16, eyes: "pill" }),
    // Golden 4-point star sparkle near upper-right of helmet
    sparkle4(96, 27, 11.5, `url(#${ids.accentGradId})`, "1", p.ink, "2.2"),
    // Cute megaphone held at lower right
    node("g", { transform: "translate(83, 87) rotate(-18)" }, [
      // Handle
      node("rect", {
        x: "-4",
        y: "6",
        width: "6.5",
        height: "14",
        rx: "3.2",
        fill: p.outfitTrim,
        stroke: p.ink,
        "stroke-width": "2.4",
      }),
      // Cone
      node("path", {
        d: "M-9 -5L16 -14L16 11L-9 2Z",
        fill: `url(#${ids.accentGradId})`,
        stroke: p.ink,
        "stroke-width": "2.6",
        "stroke-linejoin": "round",
      }),
      // Megaphone rim
      node("ellipse", {
        cx: "16",
        cy: "-1.5",
        rx: "3.6",
        ry: "12.5",
        fill: "#FFF6D6",
        stroke: p.ink,
        "stroke-width": "2.4",
      }),
    ]),
    // Tiny holding hand dot
    node("circle", {
      cx: "79",
      cy: "96",
      r: "5.5",
      fill: `url(#${ids.bodyGradId})`,
      stroke: p.ink,
      "stroke-width": "2.6",
    }),
  ],
});

const buildCloudBird: CharacterBuilder = (p, ids) => ({
  character: [
    ...curvedShoulders(p, { topY: 94, leftX: 23, rightX: 105, vNeck: true, collarInner: p.outfitTrim }),
    // Fluffy multi-lobe cloud head
    node("path", {
      d: "M35 88C24 88 18 79 20 69C16 61 21 50 31 48C34 36 47 30 59 35C66 30 78 32 84 40C95 40 105 49 104 61C109 69 105 84 93 87C86 90 44 90 35 88Z",
      fill: `url(#${ids.bodyGradId})`,
      stroke: p.ink,
      "stroke-width": "3.2",
      "stroke-linejoin": "round",
    }),
    ...organicFace(p, { cx: 63, cy: 65, eyeSpread: 13.5, kind: "dot" }),
    // Cute tiny coral-peach bird perched on top of the cloud!
    node("g", { transform: "translate(62, 27)" }, [
      // Tail feather
      node("path", {
        d: "M-11 2L-18 -3L-14 5Z",
        fill: "#F48F68",
        stroke: p.ink,
        "stroke-width": "2.2",
        "stroke-linejoin": "round",
      }),
      // Bird plump body
      node("ellipse", {
        cx: "0",
        cy: "1",
        rx: "11",
        ry: "8.5",
        fill: "#FFA57B",
        stroke: p.ink,
        "stroke-width": "2.5",
      }),
      // Wing
      node("path", {
        d: "M-4 0C-1 5 5 5 7 1",
        fill: "#F48558",
        stroke: p.ink,
        "stroke-width": "2",
        "stroke-linecap": "round",
      }),
      // Beak
      node("path", {
        d: "M10 -1L15 1L10 3Z",
        fill: "#FFD25A",
        stroke: p.ink,
        "stroke-width": "2",
        "stroke-linejoin": "round",
      }),
      // Tiny bird eye
      node("circle", { cx: "5.5", cy: "-2", r: "1.6", fill: p.ink }),
    ]),
  ],
});

const buildServerGeek: CharacterBuilder = (p, ids) => ({
  extraBg: [
    // Subtle orbital tech ring behind server bot
    node("ellipse", {
      cx: "64",
      cy: "64",
      rx: "50",
      ry: "20",
      transform: "rotate(-22 64 64)",
      fill: "none",
      stroke: "#FFFFFF",
      "stroke-width": "1.6",
      "stroke-opacity": "0.35",
      "stroke-dasharray": "6 5",
    }),
  ],
  character: [
    ...curvedShoulders(p, { topY: 94, leftX: 24, rightX: 104, vNeck: true, collarInner: p.outfitTrim }),
    // 3D side bevel right edge
    node("rect", {
      x: "34",
      y: "25",
      width: "66",
      height: "69",
      rx: "15",
      fill: p.outfitTrim,
      stroke: p.ink,
      "stroke-width": "3",
    }),
    // Front rounded-square server face chassis
    node("rect", {
      x: "28",
      y: "25",
      width: "64",
      height: "69",
      rx: "14",
      fill: `url(#${ids.bodyGradId})`,
      stroke: p.ink,
      "stroke-width": "3.2",
    }),
    ...visorFace(p, { x: 35, y: 34, w: 50, h: 32, rx: 9, eyes: "happy" }),
    // Server rack slot bar + status LEDs
    node("rect", {
      x: "37",
      y: "72",
      width: "46",
      height: "14",
      rx: "5",
      fill: "#DCE4F5",
      stroke: p.ink,
      "stroke-width": "2.2",
    }),
    node("line", {
      x1: "42",
      y1: "79",
      x2: "61",
      y2: "79",
      stroke: p.ink,
      "stroke-width": "2.6",
      "stroke-linecap": "round",
    }),
    node("circle", { cx: "69", cy: "79", r: "2.7", fill: "#38D9A9", stroke: p.ink, "stroke-width": "1.6" }),
    node("circle", { cx: "77", cy: "79", r: "2.7", fill: p.accent, stroke: p.ink, "stroke-width": "1.6" }),
  ],
});

const buildStarOrbMascot: CharacterBuilder = (p, ids) => ({
  character: [
    ...curvedShoulders(p, { topY: 88, leftX: 21, rightX: 107 }),
    // Cute round chibi head
    node("circle", {
      cx: "64",
      cy: "54",
      r: "29",
      fill: `url(#${ids.bodyGradId})`,
      stroke: p.ink,
      "stroke-width": "3.2",
    }),
    node("path", {
      d: "M47 36Q56 30 67 32",
      fill: "none",
      stroke: "#FFFFFF",
      "stroke-width": "2.8",
      "stroke-linecap": "round",
    }),
    ...organicFace(p, { cx: 64, cy: 55, eyeSpread: 11, kind: "dot" }),
    // Soft luminous halo behind golden star orb
    node("circle", {
      cx: "64",
      cy: "97",
      r: "21",
      fill: p.accent,
      "fill-opacity": "0.3",
    }),
    // Glowing golden star orb cradled in front
    node("circle", {
      cx: "64",
      cy: "97",
      r: "16.5",
      fill: `url(#${ids.accentGradId})`,
      stroke: p.ink,
      "stroke-width": "2.8",
    }),
    // 5-point crisp white star inside orb
    node("path", {
      d: "M64 85.5L67.3 92.4L75 93.4L69.4 98.7L70.8 106.2L64 102.6L57.2 106.2L58.6 98.7L53 93.4L60.7 92.4Z",
      fill: "#FFFDF2",
      stroke: p.accentDeep,
      "stroke-width": "1.4",
      "stroke-linejoin": "round",
    }),
    // Two tiny white hands holding the orb
    node("circle", {
      cx: "46",
      cy: "97",
      r: "6.5",
      fill: `url(#${ids.bodyGradId})`,
      stroke: p.ink,
      "stroke-width": "2.6",
    }),
    node("circle", {
      cx: "82",
      cy: "97",
      r: "6.5",
      fill: `url(#${ids.bodyGradId})`,
      stroke: p.ink,
      "stroke-width": "2.6",
    }),
  ],
});

const buildBookScholar: CharacterBuilder = (p, ids) => ({
  character: [
    ...curvedShoulders(p, { topY: 90, leftX: 21, rightX: 107 }),
    // Fresh green sprout growing from top spine
    node("path", {
      d: "M64 38V23",
      fill: "none",
      stroke: "#2C7A4B",
      "stroke-width": "3",
      "stroke-linecap": "round",
    }),
    node("path", {
      d: "M64 25C54 24 49 16 52 12C59 11 64 17 64 25Z",
      fill: "#80E27E",
      stroke: p.ink,
      "stroke-width": "2.4",
      "stroke-linejoin": "round",
    }),
    node("path", {
      d: "M64 23C73 21 79 14 75 10C68 10 64 15 64 23Z",
      fill: "#59C968",
      stroke: p.ink,
      "stroke-width": "2.4",
      "stroke-linejoin": "round",
    }),
    // Outer book cover backing
    node("path", {
      d: "M24 41C35 37 51 39 64 44C77 39 93 37 104 41V88C92 84 77 86 64 91C51 86 36 84 24 88Z",
      fill: p.outfitTrim,
      stroke: p.ink,
      "stroke-width": "3.2",
      "stroke-linejoin": "round",
    }),
    // Open cream book pages
    node("path", {
      d: "M27 36C39 32 53 35 64 41C75 35 89 32 101 36V82C89 78 75 81 64 87C53 81 39 78 27 82Z",
      fill: `url(#${ids.creamGradId})`,
      stroke: p.ink,
      "stroke-width": "3",
      "stroke-linejoin": "round",
    }),
    // Center book spine crease
    node("line", {
      x1: "64",
      y1: "41",
      x2: "64",
      y2: "86",
      stroke: p.ink,
      "stroke-width": "2.2",
      "stroke-opacity": "0.38",
      "stroke-linecap": "round",
    }),
    ...organicFace(p, { cx: 64, cy: 61, eyeSpread: 14, kind: "happy", glasses: true }),
    // Tiny golden pencil tucked on lower right
    node("g", { transform: "translate(95, 96) rotate(28)" }, [
      node("rect", {
        x: "-3.5",
        y: "-14",
        width: "7",
        height: "22",
        rx: "2",
        fill: `url(#${ids.accentGradId})`,
        stroke: p.ink,
        "stroke-width": "2.2",
      }),
      node("path", {
        d: "M-3.5 -14L0 -21L3.5 -14Z",
        fill: "#FFF6D9",
        stroke: p.ink,
        "stroke-width": "2",
        "stroke-linejoin": "round",
      }),
    ]),
  ],
});

const buildHeadsetSupport: CharacterBuilder = (p, ids) => ({
  character: [
    ...curvedShoulders(p, { topY: 91, leftX: 21, rightX: 107, vNeck: true, collarInner: "#FFFFFF" }),
    // Headset headband arc
    node("path", {
      d: "M29 56C29 31 44 21 64 21C84 21 99 31 99 56",
      fill: "none",
      stroke: p.outfit,
      "stroke-width": "7",
      "stroke-linecap": "round",
    }),
    node("path", {
      d: "M29 56C29 31 44 21 64 21C84 21 99 31 99 56",
      fill: "none",
      stroke: p.ink,
      "stroke-width": "2.6",
      "stroke-linecap": "round",
    }),
    // Rounded white head
    node("rect", {
      x: "32",
      y: "28",
      width: "64",
      height: "62",
      rx: "31",
      fill: `url(#${ids.bodyGradId})`,
      stroke: p.ink,
      "stroke-width": "3.2",
    }),
    ...visorFace(p, { x: 40, y: 45, w: 48, h: 32, rx: 15, eyes: "happy" }),
    // Left & right earcups
    node("rect", {
      x: "23",
      y: "46",
      width: "12",
      height: "26",
      rx: "6",
      fill: p.outfitTrim,
      stroke: p.ink,
      "stroke-width": "2.6",
    }),
    node("rect", {
      x: "93",
      y: "46",
      width: "12",
      height: "26",
      rx: "6",
      fill: p.outfitTrim,
      stroke: p.ink,
      "stroke-width": "2.6",
    }),
    // Boom mic curving toward mouth
    node("path", {
      d: "M96 71Q92 84 74 83",
      fill: "none",
      stroke: p.ink,
      "stroke-width": "2.8",
      "stroke-linecap": "round",
    }),
    node("ellipse", {
      cx: "71",
      cy: "83",
      rx: "4.6",
      ry: "3.1",
      fill: p.outfit,
      stroke: p.ink,
      "stroke-width": "2",
    }),
    // Floating mini speech bubble at upper-right
    node("g", { transform: "translate(95, 29)" }, [
      node("path", {
        d: "M-13 -9H11C14 -9 16 -7 16 -4V5C16 8 14 10 11 10H-4L-11 15L-9 10H-13C-16 10 -18 8 -18 5V-4C-18 -7 -16 -9 -13 -9Z",
        fill: "#FFFFFF",
        stroke: p.ink,
        "stroke-width": "2.2",
        "stroke-linejoin": "round",
      }),
      node("circle", { cx: "-7", cy: "0.5", r: "1.6", fill: p.outfit }),
      node("circle", { cx: "-1", cy: "0.5", r: "1.6", fill: p.outfit }),
      node("circle", { cx: "5", cy: "0.5", r: "1.6", fill: p.outfit }),
    ]),
  ],
});

const buildStarAntennaTidy: CharacterBuilder = (p, ids) => ({
  character: [
    ...curvedShoulders(p, { topY: 91, leftX: 21, rightX: 107, buttonColor: p.accent }),
    // Star antenna stem + glowing star
    node("line", {
      x1: "64",
      y1: "32",
      x2: "64",
      y2: "21",
      stroke: p.ink,
      "stroke-width": "3",
      "stroke-linecap": "round",
    }),
    sparkle4(64, 17, 10, `url(#${ids.accentGradId})`, "1", p.ink, "2.2"),
    // Side ear-caps
    node("rect", {
      x: "23",
      y: "49",
      width: "11",
      height: "22",
      rx: "5.5",
      fill: p.outfitTrim,
      stroke: p.ink,
      "stroke-width": "2.6",
    }),
    node("rect", {
      x: "94",
      y: "49",
      width: "11",
      height: "22",
      rx: "5.5",
      fill: p.outfitTrim,
      stroke: p.ink,
      "stroke-width": "2.6",
    }),
    // Rounded-square robot head
    node("rect", {
      x: "30",
      y: "31",
      width: "68",
      height: "58",
      rx: "22",
      fill: `url(#${ids.bodyGradId})`,
      stroke: p.ink,
      "stroke-width": "3.2",
    }),
    ...visorFace(p, { x: 38, y: 44, w: 52, h: 33, rx: 14, eyes: "happy" }),
    // Mini wooden-and-gold broom held upright on right
    node("g", { transform: "translate(98, 72) rotate(8)" }, [
      node("line", {
        x1: "0",
        y1: "-24",
        x2: "0",
        y2: "8",
        stroke: "#D48C46",
        "stroke-width": "4.2",
        "stroke-linecap": "round",
      }),
      node("line", {
        x1: "0",
        y1: "-24",
        x2: "0",
        y2: "8",
        stroke: p.ink,
        "stroke-width": "1.4",
        "stroke-linecap": "round",
        "stroke-opacity": "0.5",
      }),
      node("path", {
        d: "M-6 8H6L10 26H-10Z",
        fill: `url(#${ids.accentGradId})`,
        stroke: p.ink,
        "stroke-width": "2.4",
        "stroke-linejoin": "round",
      }),
      node("line", { x1: "-3", y1: "17", x2: "-4", y2: "25", stroke: p.ink, "stroke-width": "1.7", "stroke-linecap": "round" }),
      node("line", { x1: "2", y1: "17", x2: "3", y2: "25", stroke: p.ink, "stroke-width": "1.7", "stroke-linecap": "round" }),
    ]),
  ],
});

const buildMemoMedal: CharacterBuilder = (p, ids) => ({
  character: [
    ...curvedShoulders(p, { topY: 91, leftX: 20, rightX: 108, vNeck: true, collarInner: p.outfitTrim }),
    // Peeking back memo sheet
    node("rect", {
      x: "42",
      y: "27",
      width: "52",
      height: "62",
      rx: "11",
      transform: "rotate(9 68 58)",
      fill: p.outfitTrim,
      stroke: p.ink,
      "stroke-width": "2.8",
    }),
    // Main warm cream clipboard body
    node("rect", {
      x: "34",
      y: "29",
      width: "56",
      height: "64",
      rx: "12",
      fill: `url(#${ids.creamGradId})`,
      stroke: p.ink,
      "stroke-width": "3.2",
    }),
    // Top clipboard metal/wood clip
    node("rect", {
      x: "50",
      y: "22",
      width: "24",
      height: "12",
      rx: "5",
      fill: p.outfitTrim,
      stroke: p.ink,
      "stroke-width": "2.6",
    }),
    node("circle", { cx: "62", cy: "26", r: "2", fill: p.ink }),
    ...organicFace(p, { cx: 62, cy: 59, eyeSpread: 11.5, kind: "dot" }),
    // Golden star ribbon medal on lower-right
    node("g", { transform: "translate(88, 92)" }, [
      node("path", {
        d: "M-5 6L-8 22L-1 18L4 22L3 6Z",
        fill: p.accentDeep,
        stroke: p.ink,
        "stroke-width": "2.2",
        "stroke-linejoin": "round",
      }),
      node("circle", {
        cx: "0",
        cy: "0",
        r: "11",
        fill: `url(#${ids.accentGradId})`,
        stroke: p.ink,
        "stroke-width": "2.6",
      }),
      node("path", {
        d: "M0 -6.5L1.9 -2.2L6.6 -1.6L3.1 1.6L4 6.2L0 4L-4 6.2L-3.1 1.6L-6.6 -1.6L-1.9 -2.2Z",
        fill: "#FFFDF2",
      }),
    ]),
  ],
});

const buildCapsulePod: CharacterBuilder = (p, ids) => ({
  character: [
    ...curvedShoulders(p, { topY: 91, leftX: 21, rightX: 107 }),
    // Glowing chest pill badge
    node("rect", {
      x: "54",
      y: "102",
      width: "20",
      height: "9",
      rx: "4.5",
      fill: p.accent,
      stroke: p.ink,
      "stroke-width": "2.2",
    }),
    // Twin side pod thrusters / ear-pods
    node("rect", {
      x: "17",
      y: "47",
      width: "12",
      height: "24",
      rx: "6",
      fill: p.outfitTrim,
      stroke: p.ink,
      "stroke-width": "2.6",
    }),
    node("rect", {
      x: "99",
      y: "47",
      width: "12",
      height: "24",
      rx: "6",
      fill: p.outfitTrim,
      stroke: p.ink,
      "stroke-width": "2.6",
    }),
    // Wide capsule-shaped pod head
    node("rect", {
      x: "25",
      y: "31",
      width: "78",
      height: "58",
      rx: "29",
      fill: `url(#${ids.bodyGradId})`,
      stroke: p.ink,
      "stroke-width": "3.2",
    }),
    ...visorFace(p, { x: 35, y: 44, w: 58, h: 33, rx: 16.5, eyes: "pill" }),
    // Tiny top signal arcs
    node("path", {
      d: "M54 22Q64 16 74 22",
      fill: "none",
      stroke: "#FFFFFF",
      "stroke-width": "2.5",
      "stroke-linecap": "round",
      "stroke-opacity": "0.8",
    }),
    node("path", {
      d: "M58 27Q64 23 70 27",
      fill: "none",
      stroke: "#FFFFFF",
      "stroke-width": "2.3",
      "stroke-linecap": "round",
      "stroke-opacity": "0.9",
    }),
  ],
});

const buildFoxFriend: CharacterBuilder = (p, ids) => ({
  character: [
    ...curvedShoulders(p, { topY: 90, leftX: 21, rightX: 107 }),
    // Pointed cat/fox ears + pink inner ears
    node("path", {
      d: "M34 50L31 20L54 35Z",
      fill: `url(#${ids.bodyGradId})`,
      stroke: p.ink,
      "stroke-width": "3.2",
      "stroke-linejoin": "round",
    }),
    node("path", {
      d: "M37 44L35 27L49 36Z",
      fill: p.cheek,
      "fill-opacity": "0.7",
    }),
    node("path", {
      d: "M94 50L97 20L74 35Z",
      fill: `url(#${ids.bodyGradId})`,
      stroke: p.ink,
      "stroke-width": "3.2",
      "stroke-linejoin": "round",
    }),
    node("path", {
      d: "M91 44L93 27L79 36Z",
      fill: p.cheek,
      "fill-opacity": "0.7",
    }),
    // Plump white round head
    node("ellipse", {
      cx: "64",
      cy: "60",
      rx: "33",
      ry: "29",
      fill: `url(#${ids.bodyGradId})`,
      stroke: p.ink,
      "stroke-width": "3.2",
    }),
    ...organicFace(p, { cx: 64, cy: 61, eyeSpread: 13, kind: "cat" }),
    // Cozy scarf collar + golden bell
    node("path", {
      d: "M38 88Q64 97 90 88Q88 99 64 101Q40 99 38 88Z",
      fill: p.outfitTrim,
      stroke: p.ink,
      "stroke-width": "2.6",
      "stroke-linejoin": "round",
    }),
    node("circle", {
      cx: "64",
      cy: "102",
      r: "6.5",
      fill: `url(#${ids.accentGradId})`,
      stroke: p.ink,
      "stroke-width": "2.4",
    }),
    node("line", { x1: "60", y1: "103", x2: "68", y2: "103", stroke: p.ink, "stroke-width": "1.8", "stroke-linecap": "round" }),
  ],
});

const buildGuardianSteward: CharacterBuilder = (p, ids) => ({
  character: [
    ...curvedShoulders(p, { topY: 91, leftX: 21, rightX: 107, vNeck: true, collarInner: "#FFFFFF" }),
    // Rounded white head
    node("circle", {
      cx: "64",
      cy: "59",
      r: "30",
      fill: `url(#${ids.bodyGradId})`,
      stroke: p.ink,
      "stroke-width": "3.2",
    }),
    // Cozy steward cap dome
    node("path", {
      d: "M34 52C34 31 47 22 64 22C81 22 94 31 94 52C82 46 46 46 34 52Z",
      fill: p.outfit,
      stroke: p.ink,
      "stroke-width": "3.2",
      "stroke-linejoin": "round",
    }),
    // Cap rim band
    node("path", {
      d: "M32 51Q64 43 96 51",
      fill: "none",
      stroke: p.outfitTrim,
      "stroke-width": "3.2",
      "stroke-linecap": "round",
    }),
    // Golden shield crest on forehead
    node("path", {
      d: "M56 29H72V37C72 42 64 46 64 46C64 46 56 42 56 37Z",
      fill: `url(#${ids.accentGradId})`,
      stroke: p.ink,
      "stroke-width": "2.4",
      "stroke-linejoin": "round",
    }),
    ...organicFace(p, { cx: 64, cy: 65, eyeSpread: 11.5, kind: "dot" }),
  ],
});

const buildStarBeretMuse: CharacterBuilder = (p, ids) => ({
  character: [
    ...curvedShoulders(p, { topY: 91, leftX: 21, rightX: 107, buttonColor: p.accent }),
    // Plump chibi head
    node("circle", {
      cx: "64",
      cy: "60",
      r: "29",
      fill: `url(#${ids.bodyGradId})`,
      stroke: p.ink,
      "stroke-width": "3.2",
    }),
    // Tilted soft artist beret
    node("g", { transform: "rotate(-9 64 35)" }, [
      node("path", {
        d: "M30 43C24 27 42 17 65 18C87 19 101 29 94 43C80 39 45 39 30 43Z",
        fill: p.outfit,
        stroke: p.ink,
        "stroke-width": "3.2",
        "stroke-linejoin": "round",
      }),
      node("path", {
        d: "M35 42Q64 37 91 42",
        fill: "none",
        stroke: p.outfitTrim,
        "stroke-width": "2.8",
        "stroke-linecap": "round",
      }),
      node("circle", {
        cx: "64",
        cy: "15.5",
        r: "4.5",
        fill: p.accent,
        stroke: p.ink,
        "stroke-width": "2.2",
      }),
    ]),
    ...organicFace(p, { cx: 64, cy: 61, eyeSpread: 11.5, kind: "star" }),
    // Mini glowing star wand peeking on right
    node("line", {
      x1: "89",
      y1: "105",
      x2: "101",
      y2: "74",
      stroke: p.outfitTrim,
      "stroke-width": "3.6",
      "stroke-linecap": "round",
    }),
    sparkle4(102, 69, 10.5, `url(#${ids.accentGradId})`, "1", p.ink, "2.2"),
  ],
});

const buildCrystalHexMech: CharacterBuilder = (p, ids) => ({
  extraBg: [
    node("ellipse", {
      cx: "64",
      cy: "64",
      rx: "51",
      ry: "21",
      transform: "rotate(20 64 64)",
      fill: "none",
      stroke: "#FFFFFF",
      "stroke-width": "1.6",
      "stroke-opacity": "0.35",
      "stroke-dasharray": "5 5",
    }),
  ],
  character: [
    ...curvedShoulders(p, { topY: 92, leftX: 21, rightX: 107, vNeck: true, collarInner: p.outfitTrim }),
    // Twin side ear-nodes
    node("rect", {
      x: "20",
      y: "49",
      width: "11",
      height: "20",
      rx: "5",
      fill: p.outfitTrim,
      stroke: p.ink,
      "stroke-width": "2.6",
    }),
    node("rect", {
      x: "97",
      y: "49",
      width: "11",
      height: "20",
      rx: "5",
      fill: p.outfitTrim,
      stroke: p.ink,
      "stroke-width": "2.6",
    }),
    // Chamfered hexagonal mech helmet
    node("path", {
      d: "M58 24C62 22 66 22 70 24L95 36C98 38 100 41 100 45V71C100 75 98 78 95 80L70 92C66 94 62 94 58 92L33 80C30 78 28 75 28 71V45C28 41 30 38 33 36Z",
      fill: `url(#${ids.bodyGradId})`,
      stroke: p.ink,
      "stroke-width": "3.2",
      "stroke-linejoin": "round",
    }),
    // Glowing crystal diamond on forehead
    node("polygon", {
      points: "64,26 71,34 64,42 57,34",
      fill: `url(#${ids.accentGradId})`,
      stroke: p.ink,
      "stroke-width": "2.2",
      "stroke-linejoin": "round",
    }),
    ...visorFace(p, { x: 38, y: 47, w: 52, h: 31, rx: 13, eyes: "focused" }),
  ],
});

export const AVATAR_CHARACTER_BUILDERS: Record<string, CharacterBuilder> = {
  blob: buildBlobMegaphone,
  cloud: buildCloudBird,
  square: buildServerGeek,
  sparkle: buildStarOrbMascot,
  clover: buildBookScholar,
  heart: buildHeadsetSupport,
  flower: buildStarAntennaTidy,
  teardrop: buildMemoMedal,
  tablet: buildCapsulePod,
  wedge: buildFoxFriend,
  house: buildGuardianSteward,
  star: buildStarBeretMuse,
  hex: buildCrystalHexMech,
};

export function buildAvatarBadgeSpec(
  shapeKey = "blob",
  colorKey = "black",
  customColor: string | null | undefined,
  baseFill: string,
  uid: string
): AvatarBadgeSpec {
  const palette = resolveAvatarIllustrationPalette(colorKey, customColor, baseFill);
  const clipId = `${uid}-clip`;
  const bgGradId = `${uid}-bg`;
  const glowGradId = `${uid}-glow`;
  const bodyGradId = `${uid}-body`;
  const creamGradId = `${uid}-cream`;
  const accentGradId = `${uid}-accent`;

  const builder = AVATAR_CHARACTER_BUILDERS[shapeKey] || AVATAR_CHARACTER_BUILDERS.blob;
  const built = builder(palette, { bodyGradId, creamGradId, accentGradId });

  const bgNodes: AvatarSvgNode[] = [
    // Luminous 3-stop diagonal backdrop gradient
    node("circle", {
      cx: "64",
      cy: "64",
      r: "64",
      fill: `url(#${bgGradId})`,
    }),
    // Soft top-left radial glow
    node("circle", {
      cx: "40",
      cy: "34",
      r: "54",
      fill: `url(#${glowGradId})`,
    }),
    // Dreamy ambient bokeh & sparkles
    bokehDot(20, 44, 3.2, "#FFFFFF", "0.32"),
    bokehDot(106, 48, 2.8, "#FFFFFF", "0.28"),
    bokehDot(24, 84, 2.4, "#FFFFFF", "0.24"),
    bokehDot(103, 86, 3.4, "#FFFFFF", "0.22"),
    sparkle4(22, 27, 6.2, palette.sparkle, "0.88"),
    sparkle4(108, 66, 4.6, palette.sparkle, "0.75"),
    ...(built.extraBg || []),
  ];

  const rimNode = node("circle", {
    cx: "64",
    cy: "64",
    r: "62.2",
    fill: "none",
    stroke: "#FFFFFF",
    "stroke-opacity": "0.36",
    "stroke-width": "2.2",
  });

  return {
    uid,
    baseFill,
    palette,
    clipId,
    bgGradId,
    glowGradId,
    bodyGradId,
    creamGradId,
    accentGradId,
    bgNodes,
    characterNodes: built.character,
    rimNode,
  };
}
