import { Navbar } from "@/components/marketing/Navbar";
import { Hero } from "@/components/marketing/Hero";
import { LogoStrip } from "@/components/marketing/LogoStrip";
import { HowItWorks } from "@/components/marketing/HowItWorks";
import { Features } from "@/components/marketing/Features";
import { BeforeAfter } from "@/components/marketing/BeforeAfter";
import { Pricing } from "@/components/marketing/Pricing";
import { Compliance } from "@/components/marketing/Compliance";
import { Testimonials } from "@/components/marketing/Testimonials";
import { FAQ } from "@/components/marketing/FAQ";
import { CTABanner } from "@/components/marketing/CTABanner";
import { Footer } from "@/components/marketing/Footer";

export const metadata = {
  title: "Callora — AI sales rep that doesn't sleep",
  description:
    "AI-powered outbound calling, cold email, and CRM. Callora finds your ideal prospects, qualifies them, and books meetings — while you focus on closing.",
  openGraph: {
    title: "Callora — Calls that close.",
    description:
      "AI sales rep that finds, qualifies, and books meetings on your behalf.",
    url: "https://callora.ai",
    type: "website",
    images: ["/og-card.png"],
  },
};

export default function Home() {
  return (
    <div className="bg-snow text-ink">
      <Navbar />
      <main>
        <Hero />
        <LogoStrip />
        <HowItWorks />
        <Features />
        <BeforeAfter />
        <Pricing />
        <Compliance />
        <Testimonials />
        <FAQ />
        <CTABanner />
      </main>
      <Footer />
    </div>
  );
}
