"use client";

import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { signOut } from "next-auth/react";
import PaymentStep from "./_steps/PaymentStep";
import BusinessStep from "./_steps/BusinessStep";
import ProvisioningStep from "./_steps/ProvisioningStep";
import { markOnboardingComplete } from "@/app/actions/onboarding";

interface WizardProps {
  initialStep: 1 | 2 | 3;
  userEmail?: string | null;
  userName?: string | null;
  initial: {
    aiCallerName: string;
    aiCallerCompany: string;
    aiSystemPrompt: string;
    provisioningStatus:
      | "PENDING"
      | "PROVISIONING"
      | "READY"
      | "FAILED"
      | "SUSPENDED"
      | "DEPROVISIONED";
    phoneNumberE164: string | null;
  };
}

type WizardStep = "intro" | "payment" | "business" | "provisioning";

export default function OnboardingWizard({
  initial,
  userEmail,
  userName,
}: WizardProps) {
  const router = useRouter();
  const [step, setStep] = useState<WizardStep>("intro");

  const displayName = userName?.trim() || userEmail || "Account";
  const accountInitial = (userName?.trim() || userEmail || "C")
    .charAt(0)
    .toUpperCase();

  return (
    <div className="relative min-h-screen overflow-hidden bg-paper text-ink-900">
      <div
        aria-hidden
        className="pointer-events-none absolute left-1/2 top-[10%] -z-0 h-[560px] w-[560px] -translate-x-1/2"
        style={{
          background:
            "radial-gradient(circle, rgba(232,12,64,0.10), transparent 65%)",
        }}
      />

      <header className="fixed inset-x-0 top-3 z-50 px-3 sm:top-4 sm:px-5">
        <div className="mx-auto flex h-[52px] max-w-[1080px] items-center justify-between rounded-2xl border border-ink-200 bg-white/95 px-4 shadow-card backdrop-blur-xl sm:px-5">
          <Link href="/" aria-label="Callora" className="inline-flex">
            <Image
              src="/callora-horizontal.png"
              alt="Callora"
              width={120}
              height={22}
              priority
              className="h-[22px] w-auto"
            />
          </Link>
          <div className="flex items-center gap-3">
            <span
              className="hidden font-mono uppercase text-ink-500 sm:inline-flex"
              style={{ fontSize: "10.5px", letterSpacing: "0.14em" }}
            >
              Onboarding
            </span>
            <div className="flex items-center gap-2 rounded-full border border-ink-200 bg-white px-2 py-1">
              <div className="flex h-6 w-6 items-center justify-center rounded-full bg-red-50 text-[11px] font-semibold text-red-600">
                {accountInitial}
              </div>
              <span className="hidden max-w-[180px] truncate text-[12.5px] font-medium text-ink-700 sm:block">
                {displayName}
              </span>
            </div>
            <button
              type="button"
              onClick={() => signOut({ callbackUrl: "/login" })}
              className="inline-flex items-center rounded-full border border-ink-200 bg-white px-3 py-1 text-[12px] font-medium text-ink-700 transition-colors hover:bg-ink-50"
            >
              Log out
            </button>
          </div>
        </div>
      </header>

      {/* Header spacer — floating header sits above content */}
      <div className="h-[76px] sm:h-[80px]" aria-hidden />

      <main className="relative z-10 flex items-start justify-center px-4 pb-10 sm:pb-12">
        <div className="w-full max-w-[960px]">
          {step === "intro" ? (
            <IntroSlider
              onTestDrive={async () => {
                try {
                  await markOnboardingComplete();
                } catch (err) {
                  alert(
                    "Couldn't open the sandbox dashboard — please try again. " +
                      (err instanceof Error ? err.message : "")
                  );
                  return;
                }
                // Full reload so the dashboard layout re-reads onboardingStep
                // from the server (router.push can race with revalidation).
                window.location.assign("/dashboard");
              }}
              onGoLive={() => setStep("payment")}
            />
          ) : null}

          {step === "payment" ? (
            <BrandedCard
              eyebrow="Activate your account"
              title="Add your billing details."
              subtitle="One-time $25 seeds your call credits. Cancel any time — unused credits stay on your account."
              onBack={() => setStep("intro")}
            >
              <PaymentStep onComplete={() => setStep("business")} />
            </BrandedCard>
          ) : null}

          {step === "business" ? (
            <BrandedCard
              eyebrow="Tell us about your AI caller"
              title="Give your AI rep a personality."
              subtitle="Two minutes. You can edit any of this later from Settings."
              onBack={() => setStep("payment")}
            >
              <BusinessStep
                initial={{
                  aiCallerName: initial.aiCallerName,
                  aiCallerCompany: initial.aiCallerCompany,
                  aiSystemPrompt: initial.aiSystemPrompt,
                }}
                onComplete={() => setStep("provisioning")}
              />
            </BrandedCard>
          ) : null}

          {step === "provisioning" ? (
            <BrandedCard
              eyebrow="Going live"
              title="Activating your account."
              subtitle="Provisioning your phone number and AI agent. This takes ~30 seconds."
            >
              <ProvisioningStep
                initialStatus={initial.provisioningStatus}
                initialPhoneNumber={initial.phoneNumberE164}
              />
            </BrandedCard>
          ) : null}
        </div>
      </main>
    </div>
  );
}

/* ─────────────── Intro slider ─────────────── */

function IntroSlider({
  onTestDrive,
  onGoLive,
}: {
  onTestDrive: () => void | Promise<void>;
  onGoLive: () => void;
}) {
  const [active, setActive] = useState<0 | 1>(0);

  return (
    <div>
      <div className="text-center">
        <span
          className="inline-flex items-center gap-2.5 font-mono uppercase text-red-500"
          style={{ fontSize: "11px", letterSpacing: "0.14em" }}
        >
          <span aria-hidden className="inline-block h-px w-[22px] bg-red-500" />
          Welcome to Callora
        </span>
        <h1
          className="mt-2 font-sans font-bold text-ink-900"
          style={{
            fontSize: "clamp(26px, 3vw, 34px)",
            lineHeight: 1.06,
            letterSpacing: "-0.026em",
          }}
        >
          Your AI sales rep is ready.
        </h1>
        <p className="mx-auto mt-2 max-w-[48ch] text-[14px] leading-relaxed text-ink-600">
          Pick how you want to start. You can always switch later.
        </p>
      </div>

      {/* Segmented toggle */}
      <div className="mt-5 flex justify-center">
        <div className="inline-flex items-center gap-1 rounded-full border border-ink-200 bg-white p-1 shadow-card">
          <ToggleButton
            active={active === 0}
            onClick={() => setActive(0)}
            label="Try for free"
            badge="Trial"
          />
          <ToggleButton
            active={active === 1}
            onClick={() => setActive(1)}
            label="Go live"
            badge="Paid"
            activeColor="ink"
          />
        </div>
      </div>

      {/* Slider track */}
      <div className="relative mt-5 overflow-hidden rounded-3xl">
        <div
          className="flex transition-transform duration-500 ease-out"
          style={{ transform: `translateX(-${active * 100}%)` }}
        >
          <div className="w-full shrink-0 px-px">
            <TrialCard onClick={onTestDrive} />
          </div>
          <div className="w-full shrink-0 px-px">
            <GoLiveCard onClick={onGoLive} />
          </div>
        </div>
      </div>

      <p
        className="mt-5 text-center font-mono uppercase text-ink-400"
        style={{ fontSize: "10.5px", letterSpacing: "0.14em" }}
      >
        No credit card required for the trial.
      </p>
    </div>
  );
}

function ToggleButton({
  active,
  onClick,
  label,
  badge,
  activeColor = "red",
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  badge: string;
  activeColor?: "red" | "ink";
}) {
  const activeBg = activeColor === "red" ? "bg-red-500" : "bg-ink-900";
  return (
    <button
      type="button"
      onClick={onClick}
      className={`group inline-flex items-center gap-2.5 rounded-full px-5 py-2.5 text-[13px] font-semibold transition-all ${
        active ? `${activeBg} text-white` : "text-ink-700 hover:text-ink-900"
      }`}
    >
      <span
        className={`rounded-full px-2 py-0.5 font-mono uppercase ${
          active
            ? "bg-white/20 text-white"
            : "bg-ink-100 text-ink-600 group-hover:bg-ink-200"
        }`}
        style={{ fontSize: "9.5px", letterSpacing: "0.12em" }}
      >
        {badge}
      </span>
      {label}
    </button>
  );
}

function TrialCard({ onClick }: { onClick: () => void | Promise<void> }) {
  const bullets = [
    "Synthetic leads dialed by your AI rep — see the full pipeline in action",
    "Full dashboard access: campaigns, transcripts, qualified leads, analytics",
    "Zero spend. Switch to live mode any time without losing your setup",
  ];
  return (
    <article className="relative grid overflow-hidden rounded-3xl border border-ink-200 bg-white shadow-card sm:grid-cols-[1.15fr_minmax(0,1fr)]">
      <div className="relative p-6 sm:p-8">
        <span
          className="inline-flex items-center gap-2.5 font-mono uppercase text-red-500"
          style={{ fontSize: "10.5px", letterSpacing: "0.14em" }}
        >
          <span aria-hidden className="inline-block h-px w-[22px] bg-red-500" />
          Trial · free
        </span>
        <h2
          className="mt-3 font-sans font-bold text-ink-900"
          style={{
            fontSize: "clamp(24px, 2.8vw, 30px)",
            lineHeight: 1.08,
            letterSpacing: "-0.024em",
          }}
        >
          Take it for a spin.
        </h2>
        <p className="mt-2.5 max-w-[40ch] text-[14px] leading-relaxed text-ink-600">
          Experience the full product without spending a cent. Your AI rep
          makes simulated calls so you see the workflow before you commit.
        </p>

        <ul className="mt-5 space-y-2.5">
          {bullets.map((b) => (
            <li key={b} className="flex items-start gap-3">
              <span
                aria-hidden
                className="mt-[7px] inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-red-500"
              />
              <span className="text-[14px] leading-relaxed text-ink-700">{b}</span>
            </li>
          ))}
        </ul>

        <button
          type="button"
          onClick={onClick}
          className="mt-6 inline-flex items-center justify-center gap-2 rounded-full bg-red-500 px-6 py-3 text-[13.5px] font-semibold text-white transition-colors hover:bg-red-600"
          style={{ boxShadow: "0 10px 24px -8px rgba(232,12,64,.45)" }}
        >
          Open sandbox dashboard <span aria-hidden>→</span>
        </button>
      </div>

      {/* Visual side — full panel on desktop, compact strip on mobile */}
      <div
        className="relative flex items-center justify-center overflow-hidden p-6 sm:p-6"
        style={{
          background:
            "radial-gradient(circle at 70% 30%, rgba(232,12,64,0.16), transparent 60%), linear-gradient(135deg, #FFF1F4 0%, #FBFAF8 100%)",
        }}
      >
        <SandboxPreview />
      </div>
    </article>
  );
}

function GoLiveCard({ onClick }: { onClick: () => void }) {
  const bullets = [
    "Dedicated phone number provisioned in 30 seconds",
    "$25 starter credits funded directly to your account — every call deducts from this balance",
    "Real outbound calls to real prospects. Stripe-secured payment, cancel any time",
  ];
  return (
    <article className="relative grid overflow-hidden rounded-3xl border border-ink-800 bg-ink-950 text-white shadow-card sm:grid-cols-[1.15fr_minmax(0,1fr)]">
      <div className="relative p-6 sm:p-8">
        <span
          className="inline-flex items-center gap-2.5 font-mono uppercase text-red-400"
          style={{ fontSize: "10.5px", letterSpacing: "0.14em" }}
        >
          <span aria-hidden className="inline-block h-px w-[22px] bg-red-400" />
          Ready to dial
        </span>
        <h2
          className="mt-3 font-sans font-bold text-white"
          style={{
            fontSize: "clamp(24px, 2.8vw, 30px)",
            lineHeight: 1.08,
            letterSpacing: "-0.024em",
          }}
        >
          Go live now.
        </h2>
        <p className="mt-2.5 max-w-[40ch] text-[14px] leading-relaxed text-white/70">
          Connect billing, provision a number, and start dialing real
          prospects. Your AI rep is in the seat — give it the keys.
        </p>

        <ul className="mt-5 space-y-2.5">
          {bullets.map((b) => (
            <li key={b} className="flex items-start gap-3">
              <span
                aria-hidden
                className="mt-[7px] inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-red-400"
              />
              <span className="text-[14px] leading-relaxed text-white/85">{b}</span>
            </li>
          ))}
        </ul>

        <button
          type="button"
          onClick={onClick}
          className="mt-6 inline-flex items-center justify-center gap-2 rounded-full bg-red-500 px-6 py-3 text-[13.5px] font-semibold text-white transition-colors hover:bg-red-600"
          style={{ boxShadow: "0 10px 24px -8px rgba(232,12,64,.45)" }}
        >
          Activate account <span aria-hidden>→</span>
        </button>
      </div>

      {/* Visual side */}
      <div className="relative flex items-center justify-center overflow-hidden p-6 sm:p-6">
        <div
          aria-hidden
          className="absolute -right-16 -top-16 h-[340px] w-[340px] rounded-full"
          style={{
            background:
              "radial-gradient(circle, rgba(232,12,64,0.45), transparent 70%)",
          }}
        />
        <div className="relative">
          <LivePreview />
        </div>
      </div>
    </article>
  );
}

/* ─────────────── Visual preview tiles ─────────────── */

function SandboxPreview() {
  return (
    <div className="w-full max-w-[280px] rounded-2xl border border-ink-200 bg-white p-5 shadow-card">
      <div
        className="font-mono uppercase text-ink-500"
        style={{ fontSize: "9px", letterSpacing: "0.12em" }}
      >
        Sandbox · Live demo
      </div>
      <div className="mt-3 flex items-center gap-3">
        <div className="flex h-9 w-9 items-center justify-center rounded-full bg-red-50 font-semibold text-red-600">
          SF
        </div>
        <div>
          <div className="text-[13px] font-semibold text-ink-900">Sienna Fox</div>
          <div className="font-mono text-[10.5px] text-ink-500">Brookline Dental</div>
        </div>
      </div>
      <div className="mt-4 rounded-lg bg-ink-50 px-3 py-2.5 text-[12px] leading-relaxed text-ink-700">
        &ldquo;Yes, please email me your pricing. I&rsquo;m the decision-maker.&rdquo;
      </div>
      <div className="mt-3 flex items-center justify-between">
        <span
          className="rounded-full bg-emerald-50 px-2.5 py-1 font-mono uppercase text-emerald-700"
          style={{ fontSize: "9px", letterSpacing: "0.1em" }}
        >
          ● Qualified
        </span>
        <span className="font-mono text-[10.5px] text-ink-500">Score 94/100</span>
      </div>
    </div>
  );
}

function LivePreview() {
  return (
    <div className="w-full max-w-[280px] rounded-2xl border border-ink-800 bg-ink-900 p-5">
      <div
        className="font-mono uppercase text-red-400"
        style={{ fontSize: "9px", letterSpacing: "0.12em" }}
      >
        Production · Live
      </div>
      <div className="mt-3 flex items-baseline gap-2">
        <span className="font-sans text-[28px] font-bold tracking-tight text-white">
          +1
        </span>
        <span className="font-mono text-[15px] text-white/80">555 · 0142</span>
      </div>
      <div
        className="mt-1 font-mono uppercase text-white/50"
        style={{ fontSize: "9px", letterSpacing: "0.12em" }}
      >
        Dedicated outbound number
      </div>
      <div className="mt-4 border-t border-white/10 pt-3">
        <div className="flex items-center justify-between text-[11px]">
          <span className="text-white/60">Starter credits</span>
          <span className="font-semibold text-white">$25.00</span>
        </div>
        <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-white/10">
          <div className="h-full w-full bg-red-500" />
        </div>
      </div>
    </div>
  );
}

/* ─────────────── Branded card wrapper ─────────────── */

function BrandedCard({
  eyebrow,
  title,
  subtitle,
  children,
  onBack,
}: {
  eyebrow: string;
  title: string;
  subtitle: string;
  children: React.ReactNode;
  onBack?: () => void;
}) {
  return (
    <div className="mx-auto max-w-[640px]">
      <div className="text-center">
        <span
          className="inline-flex items-center gap-2.5 font-mono uppercase text-red-500"
          style={{ fontSize: "11px", letterSpacing: "0.14em" }}
        >
          <span aria-hidden className="inline-block h-px w-[22px] bg-red-500" />
          {eyebrow}
        </span>
        <h1
          className="mt-4 font-sans font-bold text-ink-900"
          style={{
            fontSize: "clamp(28px, 3.5vw, 36px)",
            lineHeight: 1.1,
            letterSpacing: "-0.026em",
          }}
        >
          {title}
        </h1>
        <p className="mx-auto mt-3 max-w-[44ch] text-[14.5px] leading-relaxed text-ink-600">
          {subtitle}
        </p>
      </div>
      <div className="mt-7 rounded-2xl border border-ink-200 bg-white p-7 shadow-card">
        {children}
      </div>
      {onBack ? (
        <div className="mt-4 text-center">
          <button
            type="button"
            onClick={onBack}
            className="font-mono uppercase text-ink-500 transition-colors hover:text-ink-900"
            style={{ fontSize: "10.5px", letterSpacing: "0.14em" }}
          >
            <span aria-hidden>←</span> Back
          </button>
        </div>
      ) : null}
    </div>
  );
}
