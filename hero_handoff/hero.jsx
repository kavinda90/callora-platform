// Callora — Poetic hero (variation 01) — refined.

const C = {
  red: '#E80C40',
  red600: '#C40835',
  red50: '#fff1f4',
  ink: '#0B0D10',
  ink800: '#1E232A',
  ink700: '#2D333C',
  ink600: '#4B525C',
  ink500: '#6B7280',
  ink300: '#C4CAD2',
  ink200: '#E1E5EA',
  ink100: '#EFF1F4',
  paper: '#FBFAF8',
};

function NavLight() {
  return (
    <nav style={{
      display: 'flex', alignItems: 'center', justifyContent: 'space-between',
      padding: '22px 56px', borderBottom: '1px solid ' + C.ink200,
    }}>
      <img src="logo-pack/callora-horizontal.png" style={{ height: 26 }} alt="Callora" />
      <div style={{ display: 'flex', gap: 36, fontSize: 14, color: C.ink700, fontWeight: 500 }}>
        <span>How it works</span><span>Features</span><span>Pricing</span><span>FAQ</span>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 18 }}>
        <span style={{ fontSize: 14, color: C.ink700, fontWeight: 500 }}>Sign in</span>
        <button style={{
          background: C.red, color: '#fff', border: 0,
          padding: '11px 22px', borderRadius: 999, fontWeight: 600, fontSize: 14, cursor: 'pointer',
          fontFamily: 'inherit',
        }}>Get started</button>
      </div>
    </nav>
  );
}

function CTAPair() {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 14, marginTop: 36 }}>
      <button style={{
        background: C.red, color: '#fff', border: 0,
        padding: '15px 26px', borderRadius: 999, fontWeight: 600, fontSize: 15,
        display: 'inline-flex', alignItems: 'center', gap: 10, cursor: 'pointer', fontFamily: 'inherit',
        boxShadow: '0 10px 24px -8px rgba(232,12,64,.45)',
      }}>Start free trial <span aria-hidden style={{ fontSize: 16 }}>→</span></button>
      <button style={{
        background: 'transparent', color: C.ink, border: 0,
        padding: '15px 18px', fontWeight: 600, fontSize: 15, fontFamily: 'inherit',
        display: 'inline-flex', alignItems: 'center', gap: 10, cursor: 'pointer',
      }}>
        <span style={{
          width: 28, height: 28, borderRadius: '50%',
          background: C.ink100,
          display: 'inline-grid', placeItems: 'center',
        }}>
          <svg width="11" height="11" viewBox="0 0 12 12"><path d="M2 1.5v9l8-4.5z" fill={C.ink} /></svg>
        </span>
        Watch the demo
      </button>
    </div>
  );
}

function Waveform({ width = 520, height = 160, bars = 64, color = C.red, faint = '#0b0d101a', seed = 1, animated = true }) {
  const arr = Array.from({ length: bars }, (_, i) => {
    const t = i / bars;
    const env = Math.sin(t * Math.PI) ** 1.4;
    const noise = (Math.sin(i * 12.9898 * seed) + 1) / 2;
    return env * (0.35 + noise * 0.65);
  });
  const bw = width / bars;
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} style={{ overflow: 'visible' }}>
      <style>{`
        @keyframes callora-bar {
          0%, 100% { transform: scaleY(0.32); }
          50%      { transform: scaleY(1.0); }
        }
        .callora-bar { transform-box: fill-box; transform-origin: center; animation: callora-bar 1.6s ease-in-out infinite; }
        @media (prefers-reduced-motion: reduce) { .callora-bar { animation: none; } }
      `}</style>
      {arr.map((v, i) => {
        const h = Math.max(2, v * height * 0.92);
        const x = i * bw + bw * 0.18;
        const y = (height - h) / 2;
        const w = bw * 0.42;
        const isAccent = i % 3 === 0 || i % 5 === 0;
        const delay = animated ? ((i * 53) % 1300) / 1000 : 0;
        const dur   = animated ? 1.2 + ((i * 17) % 9) / 10 : 0;
        return <rect key={i} x={x} y={y} width={w} height={h} rx={w / 2}
          fill={isAccent ? color : faint}
          className={animated ? 'callora-bar' : undefined}
          style={animated ? { animationDelay: `-${delay}s`, animationDuration: `${dur}s` } : undefined} />;
      })}
    </svg>
  );
}

function LiveDot() {
  return (
    <span style={{ position: 'relative', display: 'inline-flex', width: 8, height: 8 }}>
      <style>{`
        @keyframes callora-pulse {
          0%   { transform: scale(1);   opacity: .6; }
          100% { transform: scale(2.6); opacity: 0;  }
        }
      `}</style>
      <span style={{
        position: 'absolute', inset: 0, borderRadius: '50%',
        background: '#34d399', animation: 'callora-pulse 1.6s ease-out infinite',
      }} />
      <span style={{
        position: 'relative', width: 8, height: 8, borderRadius: '50%', background: '#10b981',
      }} />
    </span>
  );
}

function NowPlayingCard() {
  return (
    <div style={{
      marginTop: 22,
      background: '#fff',
      border: '1px solid ' + C.ink200,
      borderRadius: 14,
      padding: '14px 16px',
      display: 'flex', alignItems: 'center', gap: 14,
      boxShadow: '0 10px 28px -16px rgba(11,13,16,.18)',
      maxWidth: 460,
    }}>
      <div style={{
        width: 40, height: 40, borderRadius: '50%',
        background: C.red50, color: C.red600,
        display: 'grid', placeItems: 'center', fontWeight: 700, fontSize: 13,
      }}>SF</div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ fontWeight: 600, fontSize: 14, color: C.ink }}>Sienna Fox</span>
          <span style={{ fontFamily: 'JetBrains Mono, monospace', fontSize: 10, color: C.ink500 }}>· Brookline Dental</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 3 }}>
          <LiveDot />
          <span style={{ fontFamily: 'JetBrains Mono, monospace', fontSize: 11, color: C.ink600, letterSpacing: '.04em' }}>
            Qualifying · 02:14
          </span>
        </div>
      </div>
      <div style={{
        fontFamily: 'JetBrains Mono, monospace', fontSize: 10, letterSpacing: '.1em',
        color: C.red600, background: C.red50, padding: '4px 8px', borderRadius: 6, fontWeight: 600,
      }}>BOOKED →</div>
    </div>
  );
}

function HeroPoetic() {
  return (
    <div style={{ background: C.paper, minHeight: 900, display: 'flex', flexDirection: 'column' }}>
      <NavLight />
      <div style={{ flex: 1, padding: '88px 56px 64px', position: 'relative', overflow: 'hidden' }}>
        <div style={{
          position: 'absolute', left: '8%', top: '20%', width: 460, height: 460,
          background: 'radial-gradient(circle, rgba(232,12,64,0.12), transparent 65%)',
          pointerEvents: 'none',
        }} />
        <div style={{ display: 'grid', gridTemplateColumns: '1.1fr 1fr', gap: 64, alignItems: 'center', maxWidth: 1280, margin: '0 auto' }}>
          <div>
            <span style={{
              display: 'inline-flex', alignItems: 'center', gap: 12,
              fontFamily: 'JetBrains Mono, monospace', fontSize: 12, color: C.red,
              letterSpacing: '.14em', textTransform: 'uppercase', marginBottom: 28,
              padding: '6px 12px 6px 10px', border: '1px solid ' + C.red50,
              background: '#fff', borderRadius: 999,
              boxShadow: '0 1px 0 rgba(11,13,16,.04)',
            }}>
              <LiveDot />
              <span>14,238 calls placed today</span>
            </span>
            <h1 style={{
              fontSize: 96, fontWeight: 700, lineHeight: 0.95, letterSpacing: '-0.045em',
              margin: 0, color: C.ink,
            }}>
              The voice of<br/>
              <em style={{ fontStyle: 'normal', color: C.red, position: 'relative', display: 'inline-block' }}>
                connection.
                <span style={{
                  display: 'inline-block', width: 6, height: '0.78em',
                  background: C.red, marginLeft: 6, verticalAlign: '-0.06em', borderRadius: 1,
                  animation: 'callora-caret 1.05s steps(2, end) infinite',
                }}></span>
                <style>{`
                  @keyframes callora-caret { 50% { opacity: 0; } }
                  @media (prefers-reduced-motion: reduce) { @keyframes callora-caret { from, to { opacity: 1; } } }
                `}</style>
              </em>
            </h1>
            <p style={{
              marginTop: 32, fontSize: 19, lineHeight: 1.55, color: C.ink600,
              maxWidth: '46ch',
            }}>
              Callora finds your ideal prospects, qualifies them with AI, and books meetings on your behalf —
              so your team only speaks to leads who are already interested.
            </p>
            <CTAPair />
          </div>

          <div style={{ position: 'relative', display: 'grid', placeItems: 'center' }}>
            <div style={{
              position: 'absolute', inset: '14% 8%',
              background: 'radial-gradient(circle, rgba(232,12,64,0.18), transparent 70%)',
              filter: 'blur(20px)',
            }} />
            <img src="logo-pack/callora-app-tile-512.png" alt=""
                 style={{ width: 200, height: 200, borderRadius: 44, position: 'relative',
                          boxShadow: '0 30px 60px -20px rgba(232,12,64,.45), 0 8px 24px rgba(11,13,16,.10)' }} />
            <div style={{ marginTop: 36, position: 'relative', width: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
              <Waveform width={520} height={140} bars={56} color={C.red} faint="#0b0d1014" seed={3} animated />
              <NowPlayingCard />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

Object.assign(window, { HeroPoetic });
