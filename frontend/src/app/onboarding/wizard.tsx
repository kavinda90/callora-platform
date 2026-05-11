"use client";

import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import BusinessStep from "./_steps/BusinessStep";
import ProvisioningStep from "./_steps/ProvisioningStep";

interface WizardProps {
  initialStep: 1 | 2 | 3;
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

// In trial / sandbox mode the wizard collapses to a single "set up your AI
// caller" step. Payment + Vapi provisioning kick in only when the user clicks
// "Go live" from the dashboard checklist.
type WizardStep = "trial-start" | "business" | "provisioning";

export default function OnboardingWizard({ initial }: WizardProps) {
  const router = useRouter();
  const [step, setStep] = useState<WizardStep>("trial-start");

  return (
    <div className="relative min-h-screen bg-paper text-ink-900">
      <div
        aria-hidden
        className="pointer-events-none absolute left-1/2 top-[12%] -z-0 h-[480px] w-[480px] -translate-x-1/2"
        style={{
          background:
            "radial-gradient(circle, rgba(232,12,64,0.10), transparent 65%)",
        }}
      />

      <header className="relative z-10 flex items-center justify-between px-6 pt-6 sm:px-10">
        <Link href="/" aria-label="Callora" className="inline-flex">
          <Image
            src="/callora-horizontal.png"
            alt="Callora"
            width={140}
            height={26}
            priority
            className="h-[26px] w-auto"
          />
        </Link>
        <Link
          href="/dashboard"
          className="font-mono uppercase text-ink-500 transition-colors hover:text-ink-900"
          style={{ fontSize: "11px", letterSpacing: "0.14em" }}
        >
          Skip onboarding <span className="text-red-500">→</span>
        </Link>
      </header>

      <main className="relative z-10 flex min-h-[calc(100vh-72px)] items-start justify-center px-6 py-12">
        <div className="w-full max-w-[640px]">
          {step === "trial-start" ? (
            <TrialIntro
              onPickTemplate={() => router.push("/dashboard")}
              onCustom={() => setStep("business")}
            />
          ) : null}

          {step === "business" ? (
            <BrandedCard
              eyebrow="Tell us about your AI caller"
              title="Give your AI rep a personality."
              subtitle="Two minutes. You can edit any of this later from Settings."
            >
              <BusinessStep
                initial={{
                  aiCallerName: initial.aiCallerName,
                  aiCallerCompany: initial.aiCallerCompany,
                  aiSystemPrompt: initial.aiSystemPrompt,
                }}
                onComplete={() => router.push("/dashboard")}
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

function TrialIntro({
  onPickTemplate,
  onCustom,
}: {
  onPickTemplate: () => void;
  onCustom: () => void;
}) {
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
          className="mt-4 font-sans font-bold text-ink-900"
          style={{
            fontSize: "clamp(32px, 4vw, 40px)",
            lineHeight: 1.05,
            letterSpacing: "-0.028em",
          }}
        >
          Your AI sales rep is ready.
        </h1>
        <p className="mx-auto mt-4 max-w-[42ch] text-[15px] leading-relaxed text-ink-600">
          You&rsquo;re on the 14-day trial. Sandbox mode is on, so you can
          test end-to-end without spending a cent. Pick a starter campaign or
          jump straight to the dashboard.
        </p>
      </div>

      <div className="mt-8 grid gap-3.5 sm:grid-cols-2">
        <button
          type="button"
          onClick={onPickTemplate}
          className="group flex flex-col items-start gap-2 rounded-2xl border border-ink-200 bg-white p-5 text-left transition-all hover:border-red-300 hover:shadow-card"
        >
          <span
            className="font-mono uppercase text-red-500"
            style={{ fontSize: "10.5px", letterSpacing: "0.14em" }}
          >
            Fast track · recommended
          </span>
          <span className="text-[16px] font-semibold text-ink-900">
            Start with a template
          </span>
          <span className="text-[13.5px] leading-relaxed text-ink-600">
            Local services, SaaS outbound, or real-estate — opens your
            dashboard with a starter campaign ready to launch in sandbox.
          </span>
          <span className="mt-2 inline-flex items-center gap-1.5 text-[13px] font-semibold text-red-500 group-hover:text-red-600">
            Open dashboard <span aria-hidden>→</span>
          </span>
        </button>

        <button
          type="button"
          onClick={onCustom}
          className="group flex flex-col items-start gap-2 rounded-2xl border border-ink-200 bg-white p-5 text-left transition-all hover:border-red-300 hover:shadow-card"
        >
          <span
            className="font-mono uppercase text-ink-500"
            style={{ fontSize: "10.5px", letterSpacing: "0.14em" }}
          >
            Build your own
          </span>
          <span className="text-[16px] font-semibold text-ink-900">
            Custom AI caller
          </span>
          <span className="text-[13.5px] leading-relaxed text-ink-600">
            Define your AI agent&rsquo;s name, voice, and system prompt now —
            takes about two minutes.
          </span>
          <span className="mt-2 inline-flex items-center gap-1.5 text-[13px] font-semibold text-ink-700 group-hover:text-ink-900">
            Set up caller <span aria-hidden>→</span>
          </span>
        </button>
      </div>

      <p
        className="mt-8 text-center font-mono uppercase text-ink-400"
        style={{ fontSize: "10.5px", letterSpacing: "0.14em" }}
      >
        No credit card required. Add a payment method when you&rsquo;re ready
        to go live.
      </p>
    </div>
  );
}

function BrandedCard({
  eyebrow,
  title,
  subtitle,
  children,
}: {
  eyebrow: string;
  title: string;
  subtitle: string;
  children: React.ReactNode;
}) {
  return (
    <div>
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
        <p className="mx-auto mt-3 max-w-[42ch] text-[14.5px] leading-relaxed text-ink-600">
          {subtitle}
        </p>
      </div>
      <div className="mt-7 rounded-2xl border border-ink-200 bg-white p-7 shadow-card">
        {children}
      </div>
    </div>
  );
}
