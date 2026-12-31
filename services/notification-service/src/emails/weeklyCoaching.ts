import { wrapEmail } from "./_layout.js";

interface InsightInput {
  kind: "STRENGTH" | "WEAKNESS" | "ACTION_ITEM" | "COMPARISON";
  title: string;
  body: string;
}

interface WeeklyCoachingInput {
  /** The report of the whole team, for its first admin (D-038). */
  team?: boolean;
  recipientName: string;
  weekStart: string;
  stats: {
    callsTotal: number;
    callsConnected: number;
    callsQualified: number;
    callsBooked: number;
    avgDurationSec: number;
  };
  benchmarks: {
    orgRate: number | null;
    topQuartileRate: number | null;
  };
  headline: string | null;
  summary: string | null;
  insights: InsightInput[];
}

const KIND_COLORS: Record<InsightInput["kind"], { bg: string; label: string }> = {
  STRENGTH:    { bg: "#0F7B3F", label: "Strength" },
  WEAKNESS:    { bg: "#B7791F", label: "Weakness" },
  ACTION_ITEM: { bg: "#DC0014", label: "Action item" },
  COMPARISON:  { bg: "#1F4FB7", label: "Comparison" },
};

function escape(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
}

function formatPct(x: number | null): string {
  return x === null || isNaN(x) ? "—" : `${(x * 100).toFixed(1)}%`;
}

export function weeklyCoachingEmail(input: WeeklyCoachingInput): { subject: string; html: string } {
  const safeName = input.recipientName || "there";
  const repRate = input.stats.callsTotal > 0 ? input.stats.callsQualified / input.stats.callsTotal : 0;

  const hero = `
    <tr>
      <td style="background:#0D0D0D; padding:40px 40px; text-align:center;">
        <p style="color:#DC0014;font-size:13px;font-weight:700;letter-spacing:1px;text-transform:uppercase;margin:0 0 8px;">Week of ${escape(input.weekStart)}</p>
        <h2 style="color:#fff;font-size:24px;font-weight:700;margin:0 0 12px;line-height:1.3;">${input.team ? "Your team&apos;s weekly coaching report" : "Your weekly coaching digest"}</h2>
        ${input.headline ? `<p style="color:rgba(255,255,255,0.85);font-size:15px;margin:0;line-height:1.6;">${escape(input.headline)}</p>` : ""}
      </td>
    </tr>
  `;

  const stats = `
    <tr>
      <td style="padding:32px 40px 16px;">
        <table cellpadding="0" cellspacing="0" border="0" width="100%" style="border-collapse:collapse;">
          <tr>
            <td style="padding:0 8px 0 0;text-align:center;background:#fafafa;border-radius:6px;padding:16px 8px;">
              <div style="font-size:24px;font-weight:700;color:#0D0D0D;">${Number(input.stats.callsTotal) || 0}</div>
              <div style="font-size:11px;color:#666;text-transform:uppercase;letter-spacing:0.5px;margin-top:4px;">Calls</div>
            </td>
            <td style="padding:0 4px;text-align:center;background:#fafafa;border-radius:6px;padding:16px 8px;">
              <div style="font-size:24px;font-weight:700;color:#0D0D0D;">${Number(input.stats.callsConnected) || 0}</div>
              <div style="font-size:11px;color:#666;text-transform:uppercase;letter-spacing:0.5px;margin-top:4px;">Connected</div>
            </td>
            <td style="padding:0 4px;text-align:center;background:#fafafa;border-radius:6px;padding:16px 8px;">
              <div style="font-size:24px;font-weight:700;color:#0D0D0D;">${Number(input.stats.callsQualified) || 0}</div>
              <div style="font-size:11px;color:#666;text-transform:uppercase;letter-spacing:0.5px;margin-top:4px;">Qualified</div>
            </td>
            <td style="padding:0 0 0 4px;text-align:center;background:#fafafa;border-radius:6px;padding:16px 8px;">
              <div style="font-size:24px;font-weight:700;color:#0D0D0D;">${Number(input.stats.callsBooked) || 0}</div>
              <div style="font-size:11px;color:#666;text-transform:uppercase;letter-spacing:0.5px;margin-top:4px;">Booked</div>
            </td>
          </tr>
        </table>
      </td>
    </tr>
    <tr>
      <td style="padding:0 40px 16px;">
        <p style="margin:0;font-size:13px;color:#666;line-height:1.6;">
          ${input.team ? "Your team&apos;s" : "Your"} qualified-rate <strong style="color:#0D0D0D;">${formatPct(repRate)}</strong>
          ${input.team ? "" : `· Org average <strong>${formatPct(input.benchmarks.orgRate)}</strong>`}
          · Top quartile <strong>${formatPct(input.benchmarks.topQuartileRate)}</strong>
        </p>
      </td>
    </tr>
  `;

  const summary = input.summary
    ? `<tr><td style="padding:8px 40px 24px;color:#444;font-size:15px;line-height:1.7;"><p style="margin:0;">${escape(input.summary)}</p></td></tr>`
    : "";

  const insights = input.insights.map((ins) => {
    const c = KIND_COLORS[ins.kind] ?? KIND_COLORS.ACTION_ITEM;
    return `
      <tr><td style="padding:0 40px 16px;">
        <div style="border-left:4px solid ${c.bg};background:#fafafa;border-radius:0 6px 6px 0;padding:16px 18px;">
          <div style="font-size:11px;font-weight:700;color:${c.bg};text-transform:uppercase;letter-spacing:0.5px;margin:0 0 6px;">${c.label}</div>
          <div style="font-size:15px;font-weight:600;color:#0D0D0D;margin:0 0 6px;">${escape(ins.title)}</div>
          <p style="margin:0;font-size:14px;color:#444;line-height:1.6;">${escape(ins.body)}</p>
        </div>
      </td></tr>
    `;
  }).join("");

  const greeting = `
    <tr><td style="padding:24px 40px 8px;color:#0D0D0D;font-size:17px;font-weight:600;">
      Hi ${escape(safeName)},
    </td></tr>
  `;

  const body = `
    <tr><td style="padding:8px 40px 8px;color:#444;font-size:15px;line-height:1.7;">
      <p style="margin:0;">Here&apos;s your ${input.team ? "team&apos;s " : ""}AI cold-calling performance for the week and what to tighten next week.</p>
    </td></tr>
  `;

  return {
    subject: `${input.team ? "Team coaching report" : "Coaching digest"} — week of ${input.weekStart}`,
    html: wrapEmail({
      hero,
      body: greeting + body + stats + summary + insights,
      includeUnsubscribe: true,
      transactionalNote: input.team
        ? "You receive this report weekly because you are an admin of your team in Callora."
        : "You receive this digest weekly because you have assigned leads in Callora.",
    }),
  };
}
