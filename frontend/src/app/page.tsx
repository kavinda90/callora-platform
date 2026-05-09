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
  title: "Callora — The voice of connection",
  description:
    "Callora is a unified call & communications platform for modern teams. Find prospects, qualify with AI, book meetings — on autopilot.",
  openGraph: {
    title: "Callora — The voice of connection",
    description:
      "Callora is a unified call & communications platform for modern teams.",
    url: "https://callora.com",
    type: "website",
    images: ["/og-card.png"],
  },
};

export default function Home() {
  return (
    <div className="bg-paper text-ink-900">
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
