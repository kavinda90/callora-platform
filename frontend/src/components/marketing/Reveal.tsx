"use client";

import { motion, useReducedMotion } from "framer-motion";
import { Fragment, type ReactNode } from "react";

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
      initial={{ opacity: 0, y }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once, margin: "-80px" }}
      transition={{ duration: 0.55, delay, ease: [0.22, 1, 0.36, 1] }}
    >
      {children}
    </motion.div>
  );
}

type Word = { text: string; className?: string };

/**
 * Letter-level stagger animation. Each word stays atomic (no mid-word
 * break) via inline-block + whitespace-nowrap, but letters inside fade up
 * one-by-one when the heading enters the viewport.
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
                        initial={{ opacity: 0, y: 24 }}
                        whileInView={{ opacity: 1, y: 0 }}
                        viewport={{ once: true, margin: "-80px" }}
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
      initial={{ opacity: 0, y }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.6, delay, ease: [0.22, 1, 0.36, 1] }}
    >
      {children}
    </motion.div>
  );
}
