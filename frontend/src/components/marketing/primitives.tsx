import { ReactNode, ButtonHTMLAttributes, AnchorHTMLAttributes, forwardRef } from "react";
import Link from "next/link";

function cx(...parts: (string | false | null | undefined)[]) {
  return parts.filter(Boolean).join(" ");
}

export function Container({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={cx("mx-auto w-full max-w-page", className)}>{children}</div>
  );
}

export function Section({
  className,
  children,
  surface = "paper",
  id,
}: {
  className?: string;
  children: ReactNode;
  surface?: "paper" | "ink" | "white";
  id?: string;
}) {
  const bg =
    surface === "ink"
      ? "bg-ink-950 text-paper"
      : surface === "white"
        ? "bg-white text-ink-900"
        : "bg-paper text-ink-900";
  const border =
    surface === "ink"
      ? "border-ink-900"
      : "border-ink-200";
  return (
    <section
      id={id}
      className={cx("section-pad border-t", bg, border, className)}
    >
      <Container>{children}</Container>
    </section>
  );
}

export function Eyebrow({
  children,
  tone = "red",
  className,
}: {
  children: ReactNode;
  tone?: "red" | "ink";
  className?: string;
}) {
  const color = tone === "red" ? "text-red-500" : "text-ink-400";
  const lineBg = tone === "red" ? "bg-red-500" : "bg-ink-400";
  return (
    <span
      className={cx(
        "inline-flex items-center gap-2.5 font-mono uppercase",
        color,
        className,
      )}
      style={{ fontSize: "11px", letterSpacing: "0.14em", fontWeight: 500 }}
    >
      <span aria-hidden className={cx("inline-block h-px w-[22px]", lineBg)} />
      {children}
    </span>
  );
}

export function SectionTitle({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <h2
      className={cx(
        "font-sans font-bold text-ink-900 max-w-[18ch] mt-[18px]",
        className,
      )}
      style={{
        fontSize: "clamp(40px, 5.4vw, 64px)",
        lineHeight: 1.05,
        letterSpacing: "-0.035em",
      }}
    >
      {children}
    </h2>
  );
}

export function SectionLead({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <p
      className={cx("text-ink-600", className)}
      style={{
        fontSize: "clamp(17px, 1.4vw, 19px)",
        lineHeight: 1.6,
        maxWidth: "64ch",
      }}
    >
      {children}
    </p>
  );
}

export function SectionHead({
  eyebrow,
  title,
  lead,
  align = "left",
  tone = "red",
}: {
  eyebrow: string;
  title: ReactNode;
  lead?: ReactNode;
  align?: "left" | "center";
  tone?: "red" | "ink";
}) {
  return (
    <div className={cx("mb-14", align === "center" && "text-center")}>
      <Eyebrow tone={tone}>{eyebrow}</Eyebrow>
      <SectionTitle
        className={align === "center" ? "mx-auto" : undefined}
      >
        {title}
      </SectionTitle>
      {lead && (
        <div
          className={cx(
            "mt-4",
            align === "center" && "mx-auto",
          )}
        >
          <SectionLead>{lead}</SectionLead>
        </div>
      )}
    </div>
  );
}

type BtnVariant = "red" | "outline" | "ghost" | "paper";
type BtnShape = "square" | "pill";

const btnBase =
  "inline-flex items-center gap-2 font-sans font-semibold transition-colors duration-150 disabled:opacity-50 disabled:pointer-events-none";

const btnSize = "text-[13px] px-4 py-[9px]"; // 9px 16px
const btnSizeLg = "text-[14px] px-5 py-3"; // 12px 20px (used on hero/billboard pill)

function btnClasses(variant: BtnVariant, shape: BtnShape, size: "md" | "lg") {
  const radius = shape === "pill" ? "rounded-full" : "rounded-md"; // 8px
  const sized = size === "lg" ? btnSizeLg : btnSize;
  const variantCls =
    variant === "red"
      ? "bg-red-500 text-white hover:bg-red-600"
      : variant === "outline"
        ? "bg-white text-ink-800 border border-ink-200 hover:bg-ink-50"
        : variant === "paper"
          ? "bg-paper text-ink-950 hover:bg-white"
          : "bg-transparent text-ink-700 hover:text-ink-900";
  return cx(btnBase, sized, radius, variantCls);
}

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: BtnVariant;
  shape?: BtnShape;
  size?: "md" | "lg";
};

export const Btn = forwardRef<HTMLButtonElement, ButtonProps>(function Btn(
  { variant = "red", shape = "square", size = "md", className, children, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      className={cx(btnClasses(variant, shape, size), className)}
      {...rest}
    >
      {children}
    </button>
  );
});

type BtnLinkProps = AnchorHTMLAttributes<HTMLAnchorElement> & {
  href: string;
  variant?: BtnVariant;
  shape?: BtnShape;
  size?: "md" | "lg";
};

export function BtnLink({
  href,
  variant = "red",
  shape = "square",
  size = "md",
  className,
  children,
  ...rest
}: BtnLinkProps) {
  const isExternal = href.startsWith("http") || href.startsWith("mailto:");
  const cls = cx(btnClasses(variant, shape, size), className);
  if (isExternal) {
    return (
      <a href={href} className={cls} {...rest}>
        {children}
      </a>
    );
  }
  return (
    <Link href={href} className={cls}>
      {children}
    </Link>
  );
}

type PillVariant = "live" | "warm" | "dead" | "ghost";

export function Pill({
  variant = "ghost",
  children,
  className,
}: {
  variant?: PillVariant;
  children: ReactNode;
  className?: string;
}) {
  const styles: Record<PillVariant, string> = {
    live: "bg-success/10 text-success",
    warm: "bg-warning/10 text-warning",
    dead: "bg-red-500/10 text-red-700",
    ghost: "bg-ink-100 text-ink-600",
  };
  return (
    <span
      className={cx(
        "inline-flex items-center gap-1.5 rounded-full px-2.5 py-[3px] font-sans text-[11px] font-semibold",
        styles[variant],
        className,
      )}
    >
      <span
        aria-hidden
        className="inline-block h-1.5 w-1.5 rounded-full bg-current opacity-90"
      />
      {children}
    </span>
  );
}

export function StatCard({
  label,
  value,
  delta,
  deltaTone = "up",
}: {
  label: string;
  value: ReactNode;
  delta?: string;
  deltaTone?: "up" | "down";
}) {
  return (
    <div className="rounded-lg border border-ink-200 bg-white px-[18px] py-4">
      <div
        className="font-mono text-ink-500"
        style={{ fontSize: "10px", letterSpacing: "0.08em", textTransform: "uppercase" }}
      >
        {label}
      </div>
      <div
        className="mt-1 font-sans font-bold tabular-nums text-ink-900"
        style={{ fontSize: "26px", letterSpacing: "-0.02em" }}
      >
        {value}
      </div>
      {delta && (
        <div
          className={cx(
            "mt-1 font-mono text-[11px]",
            deltaTone === "down" ? "text-danger" : "text-success",
          )}
        >
          {delta}
        </div>
      )}
    </div>
  );
}

export function Card({
  children,
  className,
  surface = "white",
}: {
  children: ReactNode;
  className?: string;
  surface?: "white" | "paper";
}) {
  return (
    <div
      className={cx(
        "rounded-2xl border border-ink-200 overflow-hidden",
        surface === "paper" ? "bg-paper" : "bg-white",
        className,
      )}
    >
      {children}
    </div>
  );
}

export function MonoCap({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={cx("font-mono text-ink-500 uppercase", className)}
      style={{ fontSize: "11px", letterSpacing: "0.08em" }}
    >
      {children}
    </span>
  );
}
