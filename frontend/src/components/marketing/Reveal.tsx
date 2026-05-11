"use client";

import { motion, useReducedMotion } from "framer-motion";
import { Fragment, type ReactNode } from "react";

/**
 * Scroll-reveal wrapper. Designed to be FAIL-SAFE on mobile:
 * - `initial` does not set `opacity: 0`. If hydration / IntersectionObserver
 *   ever fails to fire, the element stays VISIBLE (just at a tiny y offset).
 *   When motion does run, the slide-up still reads as an entrance.
 * - No negative `viewport.margin` — some mobile browsers were not firing
 *   the in-view callback with `-80px`, leaving cards stuck off-screen.
 */
export function Reveal({
  children,
  className,
  delay = 0,
  y = 16,
  once = true,
}: {
  children: ReactNode;
  className?: string;
  delay?: number;
  y?: number;
  once?: boolean;
}) {
  const reduced = useReducedMotion();
  if (reduced) return <div className={className}>{children}</div>;
  return (
    <motion.div
      className={className}
      initial={{ y }}
      whileInView={{ y: 0 }}
      viewport={{ once }}
      transition={{ duration: 0.55, delay, ease: [0.22, 1, 0.36, 1] }}
    >
      {children}
    </motion.div>
  );
}

type Word = { text: string; className?: string };

/**
 * Letter-level stagger. Same fail-safe contract as Reveal — letters are
 * always painted; only their y position animates. If motion fails, the
 * heading is visible at its final layout.
 */
export function Words({
  groups,
  className,
  startDelay = 0,
  perLetter = 0.025,
}: {
  groups: Word[][];
  className?: string;
  startDelay?: number;
  perLetter?: number;
}) {
  const reduced = useReducedMotion();

  if (reduced) {
    return (
      <span className={className}>
        {groups.map((words, gi) => (
          <Fragment key={gi}>
            {words.map((w, wi) => (
              <Fragment key={wi}>
                <span className={w.className}>{w.text}</span>
                {wi < words.length - 1 || gi < groups.length - 1 ? " " : ""}
              </Fragment>
            ))}
          </Fragment>
        ))}
      </span>
    );
  }

  let i = 0;
  return (
    <span className={className}>
      {groups.map((words, gi) => (
        <Fragment key={gi}>
          {words.map((w, wi) => {
            const letters = Array.from(w.text);
            return (
              <Fragment key={wi}>
                <span
                  className={
                    "inline-block whitespace-nowrap " + (w.className ?? "")
                  }
                >
                  {letters.map((char, ci) => {
                    const delay = startDelay + i * perLetter;
                    i += 1;
                    return (
                      <motion.span
                        key={ci}
                        className="inline-block"
                        initial={{ y: 24 }}
                        whileInView={{ y: 0 }}
                        viewport={{ once: true }}
                        transition={{
                          duration: 0.45,
                          delay,
                          ease: [0.22, 1, 0.36, 1],
                        }}
                      >
                        {char}
                      </motion.span>
                    );
                  })}
                </span>
                {wi < words.length - 1 || gi < groups.length - 1 ? " " : ""}
              </Fragment>
            );
          })}
        </Fragment>
      ))}
    </span>
  );
}

/**
 * Above-the-fold entrance. Fires on mount (no scroll trigger), so the
 * IntersectionObserver risk doesn't apply — but we still avoid `opacity: 0`
 * in initial to harden against any client-side JS failure.
 */
export function HeroFade({
  children,
  delay = 0,
  y = 14,
  className,
}: {
  children: ReactNode;
  delay?: number;
  y?: number;
  className?: string;
}) {
  const reduced = useReducedMotion();
  if (reduced) return <div className={className}>{children}</div>;
  return (
    <motion.div
      className={className}
      initial={{ y }}
      animate={{ y: 0 }}
      transition={{ duration: 0.6, delay, ease: [0.22, 1, 0.36, 1] }}
    >
      {children}
    </motion.div>
  );
}
