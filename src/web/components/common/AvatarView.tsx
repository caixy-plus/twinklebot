import { useId } from "react";
import {
  buildAvatarBadgeSpec,
  type AvatarSvgNode,
} from "../../avatar-illustrations.js";
import {
  BOT_SHAPES,
  getResolvedColorMeta,
  resolveBotAvatar,
} from "../../avatars.js";

const SVG_ATTR_MAP: Record<string, string> = {
  "fill-opacity": "fillOpacity",
  "stroke-opacity": "strokeOpacity",
  "stroke-width": "strokeWidth",
  "stroke-linecap": "strokeLinecap",
  "stroke-linejoin": "strokeLinejoin",
  "stroke-dasharray": "strokeDasharray",
  "stop-color": "stopColor",
  "stop-opacity": "stopOpacity",
  "clip-path": "clipPath",
  "gradient-units": "gradientUnits",
};

function toReactSvgProps(attrs: Record<string, string>) {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(attrs)) {
    out[SVG_ATTR_MAP[k] || k] = v;
  }
  return out;
}

function renderSvgNode(node: AvatarSvgNode, key: number | string) {
  const props = toReactSvgProps(node.attrs);
  const children = node.children?.map((child, idx) => renderSvgNode(child, idx));
  switch (node.tag) {
    case "g":
      return (
        <g key={key} {...props}>
          {children}
        </g>
      );
    case "circle":
      return <circle key={key} {...props} />;
    case "rect":
      return <rect key={key} {...props} />;
    case "ellipse":
      return <ellipse key={key} {...props} />;
    case "line":
      return <line key={key} {...props} />;
    case "polygon":
      return <polygon key={key} {...props} />;
    case "path":
    default:
      return <path key={key} {...props} />;
  }
}

export function MascotSvg({
  shapeKey = "blob",
  colorKey = "black",
  customColor = null,
}: {
  shapeKey?: string;
  colorKey?: string;
  customColor?: string | null;
}) {
  const rawId = useId();
  const shape = BOT_SHAPES.find((s) => s.key === shapeKey) || BOT_SHAPES[0];
  const color = getResolvedColorMeta(colorKey, customColor);
  const colorTag = (customColor || colorKey || "black").replace(/[^a-zA-Z0-9_-]/g, "");
  const uid = `tbav-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}-${shape.key}-${colorTag}`;
  const spec = buildAvatarBadgeSpec(
    shape.key,
    colorKey,
    customColor,
    color.bright || "#616c96",
    uid
  );

  return (
    <svg viewBox="0 0 128 128" aria-hidden="true">
      <defs>
        <clipPath id={spec.clipId}>
          <circle cx="64" cy="64" r="63.5" />
        </clipPath>
        <linearGradient id={spec.bgGradId} x1="14%" y1="8%" x2="86%" y2="92%">
          <stop offset="0%" stopColor={spec.palette.bgLight} />
          <stop offset="48%" stopColor={spec.palette.bgMid} />
          <stop offset="100%" stopColor={spec.palette.bgDeep} />
        </linearGradient>
        <radialGradient id={spec.glowGradId} cx="32%" cy="26%" r="60%">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.42" />
          <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={spec.bodyGradId} x1="25%" y1="10%" x2="75%" y2="95%">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="100%" stopColor="#EAEFF9" />
        </linearGradient>
        <linearGradient id={spec.creamGradId} x1="20%" y1="10%" x2="80%" y2="95%">
          <stop offset="0%" stopColor="#FFFDF6" />
          <stop offset="100%" stopColor="#F7E5C8" />
        </linearGradient>
        <linearGradient id={spec.accentGradId} x1="15%" y1="10%" x2="85%" y2="90%">
          <stop offset="0%" stopColor={spec.palette.accent} />
          <stop offset="100%" stopColor={spec.palette.accentDeep} />
        </linearGradient>
      </defs>

      <circle cx="64" cy="64" r="64" fill={spec.baseFill} />

      <g clipPath={`url(#${spec.clipId})`}>
        {spec.bgNodes.map((n, idx) => renderSvgNode(n, `bg-${idx}`))}
        {spec.characterNodes.map((n, idx) => renderSvgNode(n, `ch-${idx}`))}
      </g>

      {renderSvgNode(spec.rimNode, "rim")}
    </svg>
  );
}

export function AvatarNode({
  avatar,
}: {
  avatar?: { shape?: string; color?: string; customColor?: string | null; imageDataUrl?: string | null } | null;
}) {
  if (avatar?.imageDataUrl) {
    return <img className="custom-avatar-img" src={avatar.imageDataUrl} alt="" />;
  }
  return (
    <MascotSvg
      shapeKey={avatar?.shape || "blob"}
      colorKey={avatar?.color || "black"}
      customColor={avatar?.customColor || null}
    />
  );
}

export function SessionAvatar({
  session,
  allSessions = [],
  primaryId = null,
  sizeVariant = "",
}: {
  session: any;
  allSessions?: any[];
  primaryId?: string | null;
  sizeVariant?: string;
}) {
  if (session?.type === "group") {
    const memberIds = Array.isArray(session.memberBotIds) ? session.memberBotIds : [];
    const members = memberIds
      .map((id: string) => allSessions.find((s: any) => s.id === id))
      .filter(Boolean)
      .slice(0, 2);

    const list =
      members.length >= 2
        ? members
        : [
            { avatar: { shape: "blob", color: "blue" } },
            { avatar: { shape: "clover", color: "green" } },
          ];

    return (
      <span className={`group-avatar-cluster ${sizeVariant}`.trim()}>
        {list.map((m: any, idx: number) => {
          const av = resolveBotAvatar(m, primaryId);
          return (
            <span key={m?.id || idx} className="cluster-member">
              <AvatarNode avatar={av} />
            </span>
          );
        })}
      </span>
    );
  }

  return <AvatarNode avatar={resolveBotAvatar(session, primaryId)} />;
}
