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
  // og:image is auto-generated from app/opengraph-image.tsx.
  openGraph: {
    title: "Callora — The voice of connection",
    description:
      "Callora is a unified call & communications platform for modern teams.",
    url: "https://coldcalling.redotglobal.agency",
    type: "website",
  },
  twitter: {
    card: "summary_large_image",
    title: "Callora — The voice of connection",
    description:
      "Callora is a unified call & communications platform for modern teams.",
  },
};

// Testimonials hidden until real customer quotes are collected.
// Set NEXT_PUBLIC_SHOW_TESTIMONIALS=1 in .env to re-enable.
const SHOW_TESTIMONIALS = process.env.NEXT_PUBLIC_SHOW_TESTIMONIALS === "1";

const SITE_URL = "https://coldcalling.redotglobal.agency";

const FAQ_LD = [
  {
    q: "How quickly can I be on a real call?",
    a: "You can start in practice mode, where the calls are made up, and go through the whole flow without calling anyone. Switch practice mode off when you want real calls.",
  },
  {
    q: "Does it sound robotic?",
    a: "It is an AI voice. It answers what the other person says instead of reading the same line on every call.",
  },
  {
    q: "What about compliance?",
    a: "Before every call, Callora checks the number against your do-not-call list and its own, and calls only at allowed local hours. Someone who asks not to be called again is added to the list. You are responsible for having consent and for following the laws that apply to your calls, such as TCPA, CASL and PDPA.",
  },
  {
    q: "Can I bring my own data?",
    a: "Yes — CSV upload for leads, and Google Calendar / Outlook integration. The CRM is built in but plays nicely with what you already use.",
  },
  {
    q: "How is this priced?",
    a: "Flat monthly subscription per plan, plus PAYG metered billing for call minutes and qualified leads. Per-org daily and monthly spend caps prevent surprises. See the pricing section above.",
  },
];

export default function Home() {
  const organization = {
    "@context": "https://schema.org",
    "@type": "Organization",
    name: "Callora",
    url: SITE_URL,
    logo: `${SITE_URL}/callora-horizontal.png`,
    description:
      "The unified call & communications platform for modern teams. Find prospects, qualify with AI, book meetings — on autopilot.",
    parentOrganization: {
      "@type": "Organization",
      name: "Redot Global",
      url: "https://redot.global",
    },
    sameAs: ["https://redot.global"],
  };

  const website = {
    "@context": "https://schema.org",
    "@type": "WebSite",
    name: "Callora",
    url: SITE_URL,
  };

  const faqPage = {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: FAQ_LD.map((item) => ({
      "@type": "Question",
      name: item.q,
      acceptedAnswer: { "@type": "Answer", text: item.a },
    })),
  };

  return (
    <div className="bg-paper text-ink-900">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(organization) }}
      />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(website) }}
      />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(faqPage) }}
      />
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
