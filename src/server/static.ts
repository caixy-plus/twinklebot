import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import type { ServerContext } from "./context.js";
import { safeTokenMatch } from "../lib/device-auth.js";
import {
  FALLBACK_HTML,
  MIME_TYPES,
  canonicalizePathSync,
  sendJson,
} from "./http-utils.js";

function serveJsBuffer(
  res: http.ServerResponse,
  method: string,
  filePath: string
) {
  const buf = fs.readFileSync(filePath);
  res.writeHead(200, {
    "Content-Type": "text/javascript; charset=utf-8",
    "Content-Length": buf.length,
    "Cache-Control": "no-cache",
  });
  if (method === "HEAD") res.end();
  else res.end(buf);
}

const NOVNC_BUILTIN_QUERY_KEYS = new Set([
  "token",
  "autoconnect",
  "resize",
  "view_only",
  "cursor_mode",
  "path",
  "sessionId",
  "botId",
  "encrypt",
  "host",
  "port",
  "password",
  "scale",
  "clip",
  "show_dot",
  "logging",
  "reconnect",
  "reconnect_delay",
  "quality",
  "compression",
  "view_clip",
  "bell",
  "repeaterID",
]);

const SAFE_NOVNC_ROUTING_KEY_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const FORBIDDEN_ROUTING_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const NOVNC_PROXY_TIMEOUT_MS = 15_000;
const NOVNC_MAX_REWRITE_BYTES = 8 * 1024 * 1024;
const NOVNC_WS_STRIPPED_HEADERS = new Set([
  "authorization",
  "cookie",
  "x-local-token",
  "x-local-control-token",
]);

export function extractNovncRoutingParams(searchParams: URLSearchParams): Record<string, string> {
  const extra: Record<string, string> = {};
  for (const [k, v] of searchParams.entries()) {
    if (
      !k ||
      NOVNC_BUILTIN_QUERY_KEYS.has(k) ||
      FORBIDDEN_ROUTING_KEYS.has(k) ||
      !SAFE_NOVNC_ROUTING_KEY_RE.test(k)
    ) {
      continue;
    }
    extra[k] = v;
  }
  return extra;
}

export function serializeJsonForInlineScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function encodeRfc3986Component(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

export function appendTokenToRelativeAssetUrl(
  rawUrl: string,
  token: string,
  extraParams?: Record<string, string>
): string {
  const tok = String(token || "").trim();
  const extraEntries = extraParams
    ? Object.entries(extraParams).filter(([k]) => Boolean(k) && k.toLowerCase() !== "token")
    : [];
  if (!tok && extraEntries.length === 0) return rawUrl;
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed || /^(?:https?:|wss?:|data:|blob:|javascript:|mailto:|\/\/|#|\/)/i.test(trimmed)) {
    return rawUrl;
  }
  const hashIdx = trimmed.indexOf("#");
  let basePart = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const hashPart = hashIdx >= 0 ? trimmed.slice(hashIdx) : "";
  let changed = false;
  if (tok && !/(?:^|[?&])token=/i.test(basePart)) {
    const sep = basePart.includes("?") ? "&" : "?";
    basePart = `${basePart}${sep}token=${encodeRfc3986Component(tok)}`;
    changed = true;
  }
  for (const [k, v] of extraEntries) {
    const escaped = k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const existingRe = new RegExp(`(?:^|[?&])${escaped}=`, "i");
    if (!existingRe.test(basePart)) {
      const sep = basePart.includes("?") ? "&" : "?";
      basePart = `${basePart}${sep}${encodeRfc3986Component(k)}=${encodeRfc3986Component(v)}`;
      changed = true;
    }
  }
  return changed ? `${basePart}${hashPart}` : rawUrl;
}

export function rewriteNovncHtmlAssets(
  html: string,
  token: string,
  extraParams?: Record<string, string>
): string {
  const tok = String(token || "").trim();
  const hasExtra = Boolean(extraParams && Object.keys(extraParams).length > 0);
  if (!tok && !hasExtra) return html;
  return html.replace(
    /<(link|script|img|input|source|audio|video|track)\b[^>]*>/gi,
    (tag) =>
      tag.replace(
        /(\b(?:href|src)\s*=\s*)(["'])([^"']+)\2/gi,
        (full, prefix, quote, val) => {
          const next = appendTokenToRelativeAssetUrl(val, tok, extraParams);
          return next === val ? full : `${prefix}${quote}${next}${quote}`;
        }
      )
  );
}

export function rewriteNovncCssAssets(
  css: string,
  token: string,
  extraParams?: Record<string, string>
): string {
  const tok = String(token || "").trim();
  const hasExtra = Boolean(extraParams && Object.keys(extraParams).length > 0);
  if (!tok && !hasExtra) return css;
  return css
    .replace(
      /url\(\s*(["']?)([^"')]+)\1\s*\)/gi,
      (full, quote, val) => {
        const next = appendTokenToRelativeAssetUrl(val, tok, extraParams);
        return next === val ? full : `url(${quote}${next}${quote})`;
      }
    )
    .replace(
      /(@import\s+)(["'])([^"']+)\2/gi,
      (full, prefix, quote, val) => {
        const next = appendTokenToRelativeAssetUrl(val, tok, extraParams);
        return next === val ? full : `${prefix}${quote}${next}${quote}`;
      }
    );
}

export function rewriteNovncJsModuleImports(
  js: string,
  token: string,
  extraParams?: Record<string, string>
): string {
  const tok = String(token || "").trim();
  const hasExtra = Boolean(extraParams && Object.keys(extraParams).length > 0);
  if (!tok && !hasExtra) return js;
  return js
    .replace(
      /(\bfrom\s*)(["'])(\.\.?\/[^"'\r\n]+)\2/g,
      (full, prefix, quote, val) => {
        const next = appendTokenToRelativeAssetUrl(val, tok, extraParams);
        return next === val ? full : `${prefix}${quote}${next}${quote}`;
      }
    )
    .replace(
      /(\bimport\s+)(["'])(\.\.?\/[^"'\r\n]+)\2/g,
      (full, prefix, quote, val) => {
        const next = appendTokenToRelativeAssetUrl(val, tok, extraParams);
        return next === val ? full : `${prefix}${quote}${next}${quote}`;
      }
    )
    .replace(
      /(\bimport\s*\(\s*)(["'])(\.\.?\/[^"'\r\n]+)\2(\s*\))/g,
      (full, prefix, quote, val, suffix) => {
        const next = appendTokenToRelativeAssetUrl(val, tok, extraParams);
        return next === val ? full : `${prefix}${quote}${next}${quote}${suffix}`;
      }
    );
}

export function handleStaticAndNoVnc(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  pathname: string,
  method: string,
  ctx: ServerContext
) {
  if (method !== "GET" && method !== "HEAD") {
    return sendJson(res, 405, { error: "method not allowed" });
  }

  if (ctx.runtimeState.deployEnv === "cloud" && pathname === "/") {
    const okBuf = Buffer.from("ok", "utf-8");
    res.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Length": okBuf.length,
      "Cache-Control": "no-store",
    });
    return method === "HEAD" ? res.end() : res.end(okBuf);
  }

  const activePublicDir = (() => {
    try {
      const resolved = ctx.getEffectivePublicDir?.();
      if (resolved && fs.existsSync(resolved)) return resolved;
    } catch {}
    return ctx.publicDir;
  })();

  // Root index.html fallback (local / desktop mode only)
  if (
    ctx.runtimeState.deployEnv !== "cloud" &&
    (pathname === "/" || pathname === "/index.html")
  ) {
    const indexPath = path.join(activePublicDir, "index.html");
    if (fs.existsSync(indexPath)) {
      const stat = fs.statSync(indexPath);
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": stat.size,
        "Cache-Control": "no-cache",
      });
      if (method === "HEAD") {
        return res.end();
      }
      return fs.createReadStream(indexPath).pipe(res);
    }

    const buf = Buffer.from(FALLBACK_HTML, "utf-8");
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": buf.length,
    });
    if (method === "HEAD") {
      return res.end();
    }
    return res.end(buf);
  }

  // Shared, browser-safe modules: check activePublicDir (OTA) first, then built dist-server/src/shared/
  if (ctx.runtimeState.deployEnv !== "cloud" && pathname === "/skills-catalog.js") {
    const otaCopy = path.join(activePublicDir, "skills-catalog.js");
    serveJsBuffer(
      res,
      method,
      fs.existsSync(otaCopy)
        ? otaCopy
        : path.join(ctx.projectRoot, "dist-server", "src", "shared", "skills-catalog.js")
    );
    return;
  }

  if (ctx.runtimeState.deployEnv !== "cloud" && pathname === "/accounts-store.js") {
    const otaCopy = path.join(activePublicDir, "accounts-store.js");
    serveJsBuffer(
      res,
      method,
      fs.existsSync(otaCopy)
        ? otaCopy
        : path.join(ctx.projectRoot, "dist-server", "src", "shared", "accounts-store.js")
    );
    return;
  }

  if (
    ctx.runtimeState.deployEnv !== "cloud" &&
    pathname.startsWith("/shared/") &&
    pathname.endsWith(".js")
  ) {
    const rel = pathname.slice("/shared/".length);
    if (!rel.includes("..") && !rel.includes("/")) {
      const otaSharedPath = path.join(activePublicDir, "shared", rel);
      const sharedPath = fs.existsSync(otaSharedPath)
        ? otaSharedPath
        : path.join(ctx.projectRoot, "dist-server", "src", "shared", rel);
      if (fs.existsSync(sharedPath)) {
        serveJsBuffer(res, method, sharedPath);
        return;
      }
    }
  }

  if (
    (method === "GET" || method === "HEAD") &&
    (pathname === "/novnc" || pathname.startsWith("/novnc/")) &&
    ctx.effectiveNovncProxyTarget
  ) {
    if (pathname === "/novnc") {
      const fwdPrefix = String(_req.headers["x-forwarded-prefix"] || "")
        .trim()
        .replace(/\/+$/, "");
      const isValidFwdPrefix =
        Boolean(fwdPrefix) &&
        fwdPrefix.startsWith("/") &&
        !fwdPrefix.startsWith("//") &&
        !fwdPrefix.includes("://") &&
        !fwdPrefix.includes("\\") &&
        !/[\x00-\x1f\x7f]/.test(fwdPrefix);
      const location = isValidFwdPrefix
        ? `${fwdPrefix}/novnc/vnc.html${url.search || ""}`
        : `novnc/vnc.html${url.search || ""}`;
      res.writeHead(302, { Location: location });
      return res.end();
    }
    try {
      const targetUrl = new URL(ctx.effectiveNovncProxyTarget);
      const queryToken = String(url.searchParams.get("token") || "").trim();
      const extraRoutingParams = extractNovncRoutingParams(url.searchParams);
      const hasExtraRoutingParams = Object.keys(extraRoutingParams).length > 0;
      const upstreamParams = new URLSearchParams(url.searchParams);
      upstreamParams.delete("token");
      const upstreamQs = upstreamParams.toString();
      const upstreamPath =
        (pathname.slice("/novnc".length) || "/") + (upstreamQs ? `?${upstreamQs}` : "");
      const isVncEntryPath =
        pathname === "/novnc/vnc.html" ||
        pathname === "/novnc/vnc_auto.html" ||
        pathname === "/novnc/vnc_lite.html";
      const needAssetParamRewrite = Boolean(queryToken || hasExtraRoutingParams);
      const mightRewriteNovnc =
        method === "GET" &&
        (isVncEntryPath || (needAssetParamRewrite && /\.(?:m?js|css)$/i.test(pathname)));
      const proxyReq = http.request(
        {
          hostname: targetUrl.hostname,
          port: Number(targetUrl.port || 80),
          path: upstreamPath,
          method,
          timeout: NOVNC_PROXY_TIMEOUT_MS,
          headers: {
            host: targetUrl.host,
            ...(mightRewriteNovnc ? { "accept-encoding": "identity" } : {}),
          },
        },
        (proxyRes) => {
          proxyRes.on("error", () => {
            if (!res.headersSent) {
              sendJson(res, 502, { error: "cloud desktop noVNC stream error" });
            } else if (!res.writableEnded) {
              res.destroy();
            }
          });
          const outHeaders = { ...proxyRes.headers };
          delete outHeaders["content-security-policy"];
          delete outHeaders["x-frame-options"];
          const statusCode = proxyRes.statusCode || 502;
          const contentType = String(proxyRes.headers["content-type"] || "");
          const isVncHtml = method === "GET" && isVncEntryPath && statusCode === 200;
          const isVncJs =
            !isVncHtml &&
            method === "GET" &&
            needAssetParamRewrite &&
            statusCode === 200 &&
            (/\.(?:m?js)$/i.test(pathname) || /javascript/i.test(contentType));
          const isVncCss =
            !isVncHtml &&
            !isVncJs &&
            method === "GET" &&
            needAssetParamRewrite &&
            statusCode === 200 &&
            (/\.css$/i.test(pathname) || /text\/css/i.test(contentType));
          if (!isVncHtml && !isVncJs && !isVncCss) {
            res.writeHead(statusCode, outHeaders);
            if (method === "HEAD") {
              proxyRes.resume();
              return res.end();
            }
            return proxyRes.pipe(res);
          }
          const chunks: Buffer[] = [];
          let receivedBytes = 0;
          let exceededLimit = false;
          proxyRes.on("data", (c: Buffer) => {
            if (exceededLimit) return;
            receivedBytes += c.length;
            if (receivedBytes > NOVNC_MAX_REWRITE_BYTES) {
              exceededLimit = true;
              chunks.length = 0;
              proxyRes.destroy();
              if (!res.headersSent) {
                sendJson(res, 502, { error: "cloud desktop noVNC response too large" });
              } else if (!res.writableEnded) {
                res.destroy();
              }
              return;
            }
            chunks.push(c);
          });
          proxyRes.on("end", () => {
            if (exceededLimit || res.writableEnded || res.headersSent) return;
            const rawText = Buffer.concat(chunks).toString("utf8");
            let outText = rawText;
            if (isVncHtml) {
              const fetchTokenHook = needAssetParamRewrite
                ? `try{var _locParams=new URLSearchParams(window.location.search);var _extraKeys=${serializeJsonForInlineScript(Object.keys(extraRoutingParams))};var _rt=_locParams.get("token");if((_rt||_extraKeys.length>0)&&typeof window.fetch==="function"){var _origFetch=window.fetch.bind(window);window.fetch=function(input,init){try{var raw=typeof input==="string"?input:input&&typeof input.url==="string"?input.url:"";if(raw&&!/^(?:data:|blob:)/i.test(raw)){var u=new URL(raw,window.location.href);if(u.origin===window.location.origin){if(_rt&&!u.searchParams.has("token"))u.searchParams.set("token",_rt);for(var _i=0;_i<_extraKeys.length;_i++){var _ek=_extraKeys[_i];if(_locParams.has(_ek)&&!u.searchParams.has(_ek))u.searchParams.set(_ek,_locParams.get(_ek));}if(typeof input==="string"){input=u.toString();}else if(typeof Request!=="undefined"&&input instanceof Request){input=new Request(u.toString(),input);}}}}catch(_){}return _origFetch(input,init);};}}catch(_){}`
                : "";
              const hideCss =
                "<style>#noVNC_control_bar_anchor,#noVNC_control_bar,#noVNC_control_bar_handle,#noVNC_control_bar_hint,#noVNC_status,#noVNC_mobile_buttons,#top_bar{display:none!important;visibility:hidden!important;pointer-events:none!important;}</style>" +
                `<script>(function(){${fetchTokenHook}window.addEventListener("message",function(e){var allowed=e.origin===window.location.origin||(window.parent!==window&&e.source===window.parent);if(!allowed)return;var d=e.data;if(d&&d.type==="twinklebot:focus_keyboard"){var el=document.getElementById("noVNC_keyboardinput");if(el){try{el.focus({preventScroll:true});}catch(_){try{el.focus();}catch(__){}}}}});if(window.parent&&window.parent!==window){var clamp01=function(v){return Math.min(1,Math.max(0,v));};var getCanvasRect=function(){var c=document.querySelector("#noVNC_container canvas")||document.querySelector("canvas");return c?c.getBoundingClientRect():null;};var tapDown=null,pinching=false,prevDist=0,prevMidX=0,prevMidY=0,lastPinchAt=0;document.addEventListener("touchstart",function(e){if(e.touches.length>=2){pinching=true;tapDown=null;lastPinchAt=Date.now();var t0=e.touches[0],t1=e.touches[1];prevDist=Math.hypot(t1.clientX-t0.clientX,t1.clientY-t0.clientY);prevMidX=(t0.clientX+t1.clientX)/2;prevMidY=(t0.clientY+t1.clientY)/2;try{e.preventDefault();}catch(_){}}},{passive:false,capture:true});document.addEventListener("touchmove",function(e){if(!pinching||e.touches.length<2)return;try{e.preventDefault();}catch(_){}var t0=e.touches[0],t1=e.touches[1];var dist=Math.hypot(t1.clientX-t0.clientX,t1.clientY-t0.clientY);var midX=(t0.clientX+t1.clientX)/2,midY=(t0.clientY+t1.clientY)/2;var scaleFactor=prevDist>0?dist/prevDist:1;var dx=midX-prevMidX,dy=midY-prevMidY;prevDist=dist;prevMidX=midX;prevMidY=midY;lastPinchAt=Date.now();var rect=getCanvasRect();var cx=rect&&rect.width>0?clamp01((midX-rect.left)/rect.width):0.5;var cy=rect&&rect.height>0?clamp01((midY-rect.top)/rect.height):0.5;window.parent.postMessage({type:"twinklebot:vnc_pinch",scaleFactor:scaleFactor,dx:dx,dy:dy,cx:cx,cy:cy},"*");},{passive:false,capture:true});var endPinch=function(e){if(pinching&&(!e.touches||e.touches.length<2)){pinching=false;prevDist=0;lastPinchAt=Date.now();window.parent.postMessage({type:"twinklebot:vnc_pinch_end"},"*");}};document.addEventListener("touchend",endPinch,{passive:true,capture:true});document.addEventListener("touchcancel",endPinch,{passive:true,capture:true});document.addEventListener("pointerdown",function(e){if(pinching||e.isPrimary===false||Date.now()-lastPinchAt<=250)return;tapDown={x:e.clientX,y:e.clientY,t:Date.now(),id:e.pointerId};},{passive:true,capture:true});document.addEventListener("pointerup",function(e){if(pinching||!tapDown||e.pointerId!==tapDown.id){tapDown=null;return;}var d=Math.hypot(e.clientX-tapDown.x,e.clientY-tapDown.y);var dt=Date.now()-tapDown.t;tapDown=null;if(d<18&&dt<650){var rect=getCanvasRect();if(rect&&rect.width>0&&rect.height>0){window.parent.postMessage({type:"twinklebot:vnc_tap",nx:clamp01((e.clientX-rect.left)/rect.width),ny:clamp01((e.clientY-rect.top)/rect.height)},"*");}}},{passive:true,capture:true});document.addEventListener("pointercancel",function(){tapDown=null;},{passive:true,capture:true});}})();</script>`;
              outText = outText.replace(
                /\bcrossorigin=(?:"anonymous"|'anonymous'|anonymous(?=[\s>]))/gi,
                'crossorigin="use-credentials"'
              );
              if (needAssetParamRewrite) {
                outText = rewriteNovncHtmlAssets(outText, queryToken, extraRoutingParams);
              }
              outText = outText.includes("</head>")
                ? outText.replace("</head>", `${hideCss}</head>`)
                : `${hideCss}${outText}`;
            } else if (isVncJs) {
              outText = rewriteNovncJsModuleImports(rawText, queryToken, extraRoutingParams);
            } else if (isVncCss) {
              outText = rewriteNovncCssAssets(rawText, queryToken, extraRoutingParams);
            }
            const outBuf = Buffer.from(outText, "utf8");
            delete outHeaders["content-encoding"];
            delete outHeaders["transfer-encoding"];
            delete outHeaders["connection"];
            outHeaders["content-length"] = String(outBuf.length);
            outHeaders["cache-control"] = queryToken ? "private, no-store" : "no-store";
            res.writeHead(200, outHeaders);
            res.end(outBuf);
          });
        }
      );
      proxyReq.on("timeout", () => {
        proxyReq.destroy(new Error("noVNC proxy timeout"));
        if (!res.headersSent) {
          sendJson(res, 504, { error: "cloud desktop noVNC timed out" });
        } else if (!res.writableEnded) {
          res.destroy();
        }
      });
      proxyReq.on("error", () => {
        if (!res.headersSent) {
          sendJson(res, 502, { error: "cloud desktop noVNC unavailable" });
        } else if (!res.writableEnded) {
          res.destroy();
        }
      });
      res.once("close", () => {
        if (!res.writableEnded) {
          proxyReq.destroy();
        }
      });
      return proxyReq.end();
    } catch {
      return sendJson(res, 502, { error: "invalid noVNC proxy target" });
    }
  }

  // Cloud / server deployment exposes API + /ws + /novnc only (no web UI)
  if (ctx.runtimeState.deployEnv === "cloud") {
    return sendJson(res, 404, { error: "not found" });
  }

  // Other static files (e.g. /public/foo or /foo)
  let subpath = pathname;
  if (subpath.startsWith("/public/")) {
    subpath = subpath.slice("/public".length);
  }
  const realPublicDir = canonicalizePathSync(activePublicDir);
  if (!realPublicDir) {
    return sendJson(res, 404, { error: "not found" });
  }
  const targetPath = path.resolve(activePublicDir, "." + subpath);
  const rel = path.relative(activePublicDir, targetPath);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return sendJson(res, 404, { error: "not found" });
  }

  if (!fs.existsSync(targetPath)) {
    return sendJson(res, 404, { error: "not found" });
  }

  const realTargetPath = canonicalizePathSync(targetPath);
  if (!realTargetPath) {
    return sendJson(res, 404, { error: "not found" });
  }
  const realRel = path.relative(realPublicDir, realTargetPath);
  if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
    return sendJson(res, 404, { error: "not found" });
  }

  const stat = fs.statSync(realTargetPath);
  if (!stat.isFile()) {
    return sendJson(res, 404, { error: "not found" });
  }

  const ext = path.extname(realTargetPath).toLowerCase();
  const contentType = MIME_TYPES[ext] || "application/octet-stream";
  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": stat.size,
    "Cache-Control": "no-cache",
  });
  if (method === "HEAD") {
    return res.end();
  }
  return fs.createReadStream(realTargetPath).pipe(res);
}

function resolveNovncTargetBot(
  store: any,
  { sessionId, botId }: { sessionId?: string; botId?: string }
): { botId: string; isAdmin: boolean } | null {
  const directBotId = String(botId || "").trim();
  if (directBotId) {
    const bot = store?.getSession?.(directBotId);
    return { botId: directBotId, isAdmin: Boolean(bot?.isAdmin) };
  }
  const sid = String(sessionId || "").trim();
  if (!sid) return null;
  const sess = store?.getSession?.(sid);
  if (!sess) return { botId: sid, isAdmin: false };
  if (sess.type === "group") {
    const memberIds: string[] = Array.isArray(sess.memberBotIds)
      ? sess.memberBotIds
      : Array.isArray(sess.memberIds)
        ? sess.memberIds
        : [];
    const firstMemberId = memberIds[0];
    if (firstMemberId) {
      const m = store?.getSession?.(firstMemberId);
      return { botId: firstMemberId, isAdmin: Boolean(m?.isAdmin) };
    }
    return null;
  }
  return { botId: sess.id || sid, isAdmin: Boolean(sess.isAdmin) };
}

export function createNovncUpgradeHandler(ctx: ServerContext) {
  return (req: http.IncomingMessage, socket: any, head: Buffer, parsedUrl: URL) => {
    if (
      (parsedUrl.pathname === "/novnc/websockify" ||
        parsedUrl.pathname === "/novnc/websockify/") &&
      ctx.effectiveNovncProxyTarget
    ) {
      const relayIngress = Boolean((req as any).__twinkleRelayIngress);
      if (
        (relayIngress || ctx.runtimeState.deployEnv === "local") &&
        !ctx.deviceAuth.isAuthorized(req, parsedUrl, {
          allowLoopbackBypass: !relayIngress,
          relayAccessToken: ctx.relayManager?.getAccessToken?.() || "",
        })
      ) {
        socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      if (ctx.runtimeState.deployEnv === "cloud" && ctx.finalConfig.cloudAuthToken) {
        const authHeader = String(req.headers.authorization || "").trim();
        const bearerTok = authHeader.toLowerCase().startsWith("bearer ")
          ? authHeader.slice(7).trim()
          : "";
        const queryTok = (parsedUrl.searchParams.get("token") || "").trim();
        if (!safeTokenMatch(bearerTok || queryTok, ctx.finalConfig.cloudAuthToken)) {
          socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
          socket.destroy();
          return;
        }
      }
      const sessionId = (parsedUrl.searchParams.get("sessionId") || "").trim();
      const botIdParam = (parsedUrl.searchParams.get("botId") || "").trim();
      const targetBot = resolveNovncTargetBot(ctx.store, { sessionId, botId: botIdParam });

      void (async () => {
        let clientClosedEarly = false;
        const onEarlyClose = () => {
          clientClosedEarly = true;
        };
        const onEarlyError = () => {
          clientClosedEarly = true;
          if (!socket.destroyed) socket.destroy();
        };
        socket.once("close", onEarlyClose);
        socket.once("error", onEarlyError);
        try {
          const targetUrl = new URL(ctx.effectiveNovncProxyTarget);
          let upPort = Number(targetUrl.port || 80);
          const upHost = targetUrl.hostname;

          if (targetBot && ctx.executor?.call) {
            try {
              const ensured: any = await ctx.executor.call(
                "/displays/ensure",
                {
                  bot_id: targetBot.botId,
                  is_admin: targetBot.isAdmin,
                  start_browser: false,
                },
                { timeoutMs: 8000 }
              );
              const dynPort = Number(ensured?.novnc_port || 0);
              if (Number.isInteger(dynPort) && dynPort >= 6080 && dynPort <= 65535) {
                upPort = dynPort;
              }
            } catch {
              // Fall back cleanly to legacy :1 / 6080 if remote executor lacks multi-display
            }
          }

          socket.removeListener("close", onEarlyClose);
          if (clientClosedEarly || socket.destroyed) {
            socket.removeListener("error", onEarlyError);
            return;
          }

          const upstreamSearchParams = new URLSearchParams(parsedUrl.searchParams);
          upstreamSearchParams.delete("token");
          upstreamSearchParams.delete("sessionId");
          upstreamSearchParams.delete("botId");
          const upstreamQs = upstreamSearchParams.toString();
          const upstreamQueryStr = upstreamQs ? `?${upstreamQs}` : "";

          const upSocket = net.connect(upPort, upHost, () => {
            const headerLines: string[] = [];
            for (const [k, v] of Object.entries(req.headers || {})) {
              if (v === undefined) continue;
              const lowerKey = k.toLowerCase();
              if (NOVNC_WS_STRIPPED_HEADERS.has(lowerKey)) continue;
              if (lowerKey === "host") {
                headerLines.push(`Host: ${upHost}:${upPort}`);
              } else if (Array.isArray(v)) {
                for (const item of v) headerLines.push(`${k}: ${item}`);
              } else {
                headerLines.push(`${k}: ${v}`);
              }
            }
            const upReq =
              `GET /websockify${upstreamQueryStr} HTTP/1.1\r\n` +
              `${headerLines.join("\r\n")}\r\n\r\n`;
            upSocket.write(upReq);
            if (head && head.length > 0) upSocket.write(head);
            socket.pipe(upSocket);
            upSocket.pipe(socket);
          });
          const cleanup = () => {
            if (!socket.destroyed) socket.destroy();
            if (!upSocket.destroyed) upSocket.destroy();
          };
          socket.removeListener("error", onEarlyError);
          upSocket.on("error", cleanup);
          socket.on("error", cleanup);
          upSocket.on("close", () => {
            if (!socket.destroyed) socket.destroy();
          });
          socket.on("close", () => {
            if (!upSocket.destroyed) upSocket.destroy();
          });
        } catch {
          socket.removeListener("close", onEarlyClose);
          socket.removeListener("error", onEarlyError);
          if (!socket.destroyed) {
            socket.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
            socket.destroy();
          }
        }
      })();
      return;
    }
    socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    socket.destroy();
  };
}
