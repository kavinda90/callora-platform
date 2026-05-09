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
    url: "https://coldcalling.redotglobal.agency",
    type: "website",
    // Brand mark on solid red. Replace with a 1200x630 designed OG card when available.
    images: [
      {
        url: "/callora-icon-on-red.png",
        width: 1024,
        height: 1024,
        alt: "Callora",
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    title: "Callora — The voice of connection",
    description:
      "Callora is a unified call & communications platform for modern teams.",
    images: ["/callora-icon-on-red.png"],
  },
};

// Testimonials hidden until real customer quotes are collected.
// Set NEXT_PUBLIC_SHOW_TESTIMONIALS=1 in .env to re-enable.
const SHOW_TESTIMONIALS = process.env.NEXT_PUBLIC_SHOW_TESTIMONIALS === "1";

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
        {SHOW_TESTIMONIALS && <Testimonials />}
        <FAQ />
        <CTABanner />
      </main>
      <Footer />
    </div>
  );
}
