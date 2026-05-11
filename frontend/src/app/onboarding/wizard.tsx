"use client";

import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import PaymentStep from "./_steps/PaymentStep";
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

type WizardStep = "intro" | "payment" | "business" | "provisioning";

export default function OnboardingWizard({ initial }: WizardProps) {
  const router = useRouter();
  const [step, setStep] = useState<WizardStep>("intro");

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

      <header className="relative z-10 flex items-center px-6 pt-6 sm:px-10">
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
      </header>

      <main className="relative z-10 flex min-h-[calc(100vh-72px)] items-start justify-center px-6 py-12">
        <div className="w-full max-w-[640px]">
          {step === "intro" ? (
            <Intro
              onTestDrive={() => router.push("/dashboard")}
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

function Intro({
  onTestDrive,
  onGoLive,
}: {
  onTestDrive: () => void;
  onGoLive: () => void;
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
        <p className="mx-auto mt-4 max-w-[44ch] text-[15px] leading-relaxed text-ink-600">
          Pick how you want to start. Take it for a spin without spending a
          cent, or activate your account to start dialing real prospects today.
        </p>
      </div>

      <div className="mt-8 grid gap-3.5 sm:grid-cols-2">
        <button
          type="button"
          onClick={onTestDrive}
          className="group flex flex-col items-start gap-2 rounded-2xl border border-ink-200 bg-white p-5 text-left transition-all hover:border-red-300 hover:shadow-card"
        >
          <span
            className="font-mono uppercase text-red-500"
            style={{ fontSize: "10.5px", letterSpacing: "0.14em" }}
          >
            Trial · free
          </span>
          <span className="text-[16px] font-semibold text-ink-900">
            Take it for a spin
          </span>
          <span className="text-[13.5px] leading-relaxed text-ink-600">
            Experience the full product end-to-end with synthetic leads and
            simulated calls. See the workflow before you commit.
          </span>
          <span className="mt-2 inline-flex items-center gap-1.5 text-[13px] font-semibold text-red-500 group-hover:text-red-600">
            Open dashboard <span aria-hidden>→</span>
          </span>
        </button>

        <button
          type="button"
          onClick={onGoLive}
          className="group flex flex-col items-start gap-2 rounded-2xl border border-ink-200 bg-white p-5 text-left transition-all hover:border-red-300 hover:shadow-card"
        >
          <span
            className="font-mono uppercase text-ink-700"
            style={{ fontSize: "10.5px", letterSpacing: "0.14em" }}
          >
            Ready to dial
          </span>
          <span className="text-[16px] font-semibold text-ink-900">
            Go live now
          </span>
          <span className="text-[13.5px] leading-relaxed text-ink-600">
            Connect a payment method, provision your dedicated number, and
            place real outbound calls. Charged $25 in starter credits.
          </span>
          <span className="mt-2 inline-flex items-center gap-1.5 text-[13px] font-semibold text-ink-700 group-hover:text-ink-900">
            Activate account <span aria-hidden>→</span>
          </span>
        </button>
      </div>

      <p
        className="mt-8 text-center font-mono uppercase text-ink-400"
        style={{ fontSize: "10.5px", letterSpacing: "0.14em" }}
      >
        No credit card required for the trial.
      </p>
    </div>
  );
}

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
