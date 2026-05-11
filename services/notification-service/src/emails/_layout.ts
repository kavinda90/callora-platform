import { APP_URL } from "../lib/email.js";

export { APP_URL };

/* ─────────────── Tokens ─────────────── */

export const E = {
  red: "#E80C40",
  red600: "#C40835",
  red50: "#FFF1F4",
  ink: "#0B0D10",
  ink800: "#1E232A",
  ink700: "#2D333C",
  ink600: "#4B525C",
  ink500: "#6B7280",
  ink300: "#C4CAD2",
  ink200: "#E1E5EA",
  ink100: "#EFF1F4",
  ink50: "#F7F8FA",
  paper: "#FBFAF8",
  success: "#058A4F",
  warning: "#C97A05",
  // Font stacks — Manrope/JetBrains Mono with universal fallbacks (Outlook can't load Google fonts).
  font:
    "'Manrope', -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif",
  mono:
    "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
};

/* ─────────────── Shared chrome ─────────────── */

export function escapeHtml(s: string): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!),
  );
}

function brandHeader(): string {
  return `
    <tr>
      <td style="padding:24px 32px; border-bottom:1px solid ${E.ink200}; background:${E.paper};">
        <table cellpadding="0" cellspacing="0" border="0">
          <tr>
            <td style="vertical-align:middle; padding-right:10px;">
              <div style="width:10px; height:10px; border-radius:50%; background:${E.red}; box-shadow:0 0 0 3px ${E.red50};"></div>
            </td>
            <td style="vertical-align:middle;">
              <span style="font-family:${E.font}; font-weight:800; font-size:18px; letter-spacing:-0.01em; color:${E.ink};">Callora</span>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  `;
}

function brandFooter(includeUnsubscribe: boolean, transactionalNote?: string): string {
  const unsub = includeUnsubscribe
    ? `&nbsp;·&nbsp;<a href="${APP_URL}/preferences" style="color:${E.ink500}; text-decoration:underline;">Manage preferences</a>&nbsp;·&nbsp;<a href="${APP_URL}/unsubscribe" style="color:${E.ink500}; text-decoration:underline;">Unsubscribe</a>`
    : "";
  const note = transactionalNote
    ? `<div style="margin-top:10px; font-family:${E.font}; font-size:11px; color:${E.ink500}; line-height:1.6;">${transactionalNote}</div>`
    : "";
  return `
    <table cellpadding="0" cellspacing="0" border="0" width="600" align="center" style="width:600px; max-width:600px; margin:20px auto 0;">
      <tr>
        <td style="padding:20px 8px; text-align:center;">
          <div style="font-family:${E.mono}; font-size:10px; color:${E.ink500}; letter-spacing:0.12em; text-transform:uppercase;">
            Callora &middot; By Redot Global
          </div>
          <div style="font-family:${E.font}; font-size:11px; color:${E.ink500}; margin-top:8px; line-height:1.6;">
            <a href="${APP_URL}/terms" style="color:${E.ink500}; text-decoration:underline;">Terms</a>
            &nbsp;·&nbsp;
            <a href="${APP_URL}/privacy" style="color:${E.ink500}; text-decoration:underline;">Privacy</a>
            ${unsub}
          </div>
          <div style="font-family:${E.font}; font-size:11px; color:${E.ink500}; margin-top:6px;">
            &copy; ${new Date().getFullYear()} Redot Global. All rights reserved.
          </div>
          ${note}
        </td>
      </tr>
    </table>
  `;
}

/* ─────────────── New composer (preferred) ─────────────── */

export function composeEmail(opts: {
  preheader?: string;
  content: string;
  includeUnsubscribe?: boolean;
  transactionalNote?: string;
}): string {
  const { preheader = "", content, includeUnsubscribe = false, transactionalNote } = opts;
  const preheaderDiv = preheader
    ? `<div style="font-size:0; line-height:0; color:${E.ink50}; opacity:0; height:0; max-height:0; overflow:hidden; mso-hide:all;">${escapeHtml(preheader)}</div>`
    : "";
  return `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
  <meta name="color-scheme" content="light dark"/>
  <meta name="supported-color-schemes" content="light dark"/>
  <title>Callora</title>
</head>
<body style="margin:0; padding:0; background:${E.ink50}; font-family:${E.font}; color:${E.ink};">
  ${preheaderDiv}
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background:${E.ink50};">
    <tr>
      <td align="center" style="padding:40px 16px 24px;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="600" style="width:600px; max-width:600px; background:${E.paper}; border-radius:14px; overflow:hidden; border:1px solid ${E.ink200};">
          ${brandHeader()}
          <tr><td style="padding:0;">${content}</td></tr>
        </table>
        ${brandFooter(includeUnsubscribe, transactionalNote)}
      </td>
    </tr>
  </table>
</body>
</html>`;
}

/* ─────────────── Legacy composer (kept for back-compat) ─────────────── */

export function wrapEmail(options: {
  hero: string;
  body: string;
  includeUnsubscribe?: boolean;
  transactionalNote?: string;
}): string {
  const { hero, body, includeUnsubscribe = false, transactionalNote } = options;
  return composeEmail({
    content: `${hero}${body}`,
    includeUnsubscribe,
    transactionalNote,
  });
}

/* ─────────────── Building blocks ─────────────── */

export function eyebrow(text: string, color = E.red): string {
  return `<div style="font-family:${E.mono}; font-size:11px; color:${color}; letter-spacing:0.14em; text-transform:uppercase; font-weight:600;">${text}</div>`;
}

export function h1(html: string, color = E.ink): string {
  return `<h1 style="font-family:${E.font}; font-weight:700; font-size:30px; line-height:1.15; letter-spacing:-0.022em; color:${color}; margin:14px 0 0;">${html}</h1>`;
}

export function bodyText(html: string, color = E.ink700): string {
  return `<p style="font-family:${E.font}; font-weight:400; font-size:15px; line-height:1.6; color:${color}; margin:14px 0 0;">${html}</p>`;
}

export function divider(): string {
  return `<hr style="border:0; border-top:1px solid ${E.ink200}; margin:28px 0;"/>`;
}

export function ctaButton(label: string, url: string, color = E.red): string {
  return `
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0;">
      <tr>
        <td style="background:${color}; border-radius:999px;">
          <a href="${url}" style="display:inline-block; padding:14px 28px; font-family:${E.font}; font-weight:600; font-size:14px; color:#ffffff; text-decoration:none;">${label}</a>
        </td>
      </tr>
    </table>
  `;
}

export function softCard(htmlContent: string): string {
  return `<div style="background:#ffffff; border:1px solid ${E.ink200}; border-radius:12px; padding:18px 20px; margin:18px 0 0;">${htmlContent}</div>`;
}

export function highlightBox(htmlContent: string): string {
  return `<div style="background:${E.ink50}; border-left:3px solid ${E.red}; padding:14px 18px; margin:22px 0 0; border-radius:8px;">
    <p style="margin:0; font-family:${E.font}; font-size:14px; line-height:1.6; color:${E.ink700};">${htmlContent}</p>
  </div>`;
}

export function quoteBlock(text: string, who: string): string {
  return `<div style="padding:20px 22px; background:${E.ink50}; border-radius:12px; border-left:3px solid ${E.red}; margin-top:18px;">
    <div style="font-family:${E.font}; font-size:15px; line-height:1.55; color:${E.ink}; font-style:italic;">&ldquo;${escapeHtml(text)}&rdquo;</div>
    <div style="font-family:${E.mono}; font-size:10px; color:${E.ink500}; letter-spacing:0.1em; text-transform:uppercase; margin-top:10px;">— ${escapeHtml(who)}</div>
  </div>`;
}

export function statRow(
  items: Array<{ label: string; value: string; delta?: string }>,
): string {
  const cells = items
    .map(
      (it, i) => `
      <td style="padding:14px 16px; background:#ffffff; border:1px solid ${E.ink200}; ${i ? "border-left:0;" : ""} vertical-align:top; width:${Math.floor(100 / items.length)}%;">
        <div style="font-family:${E.mono}; font-size:9px; color:${E.ink500}; letter-spacing:0.1em; text-transform:uppercase;">${escapeHtml(it.label)}</div>
        <div style="font-family:${E.font}; font-weight:700; font-size:22px; color:${E.ink}; margin-top:4px; letter-spacing:-0.018em;">${escapeHtml(it.value)}</div>
        ${
          it.delta
            ? `<div style="font-family:${E.mono}; font-size:10px; color:${it.delta.startsWith("-") || it.delta.includes("↓") ? E.red : E.success}; margin-top:2px;">${escapeHtml(it.delta)}</div>`
            : ""
        }
      </td>`,
    )
    .join("");
  return `
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin-top:18px; border-collapse:separate;">
      <tr>${cells}</tr>
    </table>
  `;
}

/* ─────────────── Inner section wrapper ─────────────── */

export function section(htmlContent: string): string {
  return `<div style="padding:36px 32px 32px;">${htmlContent}</div>`;
}
