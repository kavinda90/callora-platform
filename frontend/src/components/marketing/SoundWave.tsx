"use client";

import { useEffect, useRef } from "react";

type Props = {
  bars?: number;
  className?: string;
};

/**
 * Audio-style waveform: vertical bars with three height tiers (short on the
 * edges, tallest in the middle) and per-bar randomized animation durations
 * so the bars pulse out of phase and read as a live waveform.
 */
export function SoundWave({ bars = 96, className = "" }: Props) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!ref.current) return;
    const items = ref.current.querySelectorAll<HTMLSpanElement>(".bar");
    items.forEach((b) => {
      const dur = (Math.random() * 0.5 + 0.2).toFixed(3); // 0.20s – 0.70s
      b.style.animationDuration = `${dur}s`;
    });
  }, [bars]);

  return (
    <div
      ref={ref}
      aria-hidden
      className={"flex h-[200px] items-center justify-center gap-[3px] " + className}
    >
      {Array.from({ length: bars }).map((_, i) => {
        const fromStart = i;
        const fromEnd = bars - 1 - i;
        const minPos = Math.min(fromStart, fromEnd);
        let anim = "animate-wave-lg";
        if (minPos < Math.max(3, Math.floor(bars * 0.06))) anim = "animate-wave-sm";
        else if (minPos < Math.max(8, Math.floor(bars * 0.15))) anim = "animate-wave-md";
        return (
          <span
            key={i}
            className={`bar block w-[2px] rounded-full bg-red-400 ${anim}`}
          />
        );
      })}
    </div>
  );
}
