import { ImageResponse } from "next/og";

export const runtime = "edge";
export const alt = "Callora — The voice of connection";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

export default async function OGImage() {
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          background: "#FBFAF8",
          display: "flex",
          flexDirection: "column",
          padding: "64px 80px",
          position: "relative",
          fontFamily: "sans-serif",
        }}
      >
        {/* Soft red radial glow, mirroring the hero */}
        <div
          style={{
            position: "absolute",
            left: 60,
            top: 220,
            width: 520,
            height: 520,
            background:
              "radial-gradient(circle, rgba(232,12,64,0.20), transparent 65%)",
            display: "flex",
          }}
        />

        {/* Wordmark */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 12,
            color: "#0B0D10",
            fontWeight: 700,
            fontSize: 32,
            letterSpacing: "-0.01em",
          }}
        >
          <span
            style={{
              width: 22,
              height: 22,
              background: "#E80C40",
              borderRadius: 6,
              display: "flex",
            }}
          />
          Callora
        </div>

        <div style={{ flexGrow: 1, display: "flex" }} />

        {/* Headline */}
        <div
          style={{
            color: "#0B0D10",
            fontSize: 124,
            fontWeight: 700,
            lineHeight: 0.96,
            letterSpacing: "-0.045em",
            display: "flex",
            flexDirection: "column",
          }}
        >
          <div style={{ display: "flex" }}>The voice of</div>
          <div style={{ display: "flex", color: "#E80C40" }}>connection.</div>
        </div>

        {/* Mono eyebrow */}
        <div
          style={{
            marginTop: 32,
            display: "flex",
            alignItems: "center",
            gap: 14,
            color: "#4B525C",
            fontSize: 18,
            letterSpacing: "0.14em",
            textTransform: "uppercase",
            fontFamily: "monospace",
          }}
        >
          <span style={{ width: 24, height: 1, background: "#E80C40", display: "flex" }} />
          AI Outbound Calling · By Redot Global
        </div>
      </div>
    ),
    { ...size },
  );
}
