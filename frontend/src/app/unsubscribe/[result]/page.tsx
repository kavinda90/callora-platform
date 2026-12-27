import type { Metadata } from "next";
import { notFound } from "next/navigation";

export const metadata: Metadata = { title: "Unsubscribe", robots: { index: false } };

/** notification-service sends people here from an email's unsubscribe link. They aren't customers of ours. */
const TEXTS: Record<string, { title: string; text: string }> = {
  success: {
    title: "You're unsubscribed.",
    text: "This sender won't email you again. An email already on its way may still arrive.",
  },
  callora: {
    title: "You're unsubscribed.",
    text: "Callora won't send you tips, trial reminders, new-lead alerts or weekly summaries any more. You'll still get emails about your account, such as password resets and payment problems.",
  },
  error: {
    title: "We couldn't unsubscribe you.",
    text: "Open the unsubscribe link in the email again in a few minutes. If that doesn't work, reply to the email and change its subject to “unsubscribe”.",
  },
};

export default async function UnsubscribePage({ params }: { params: Promise<{ result: string }> }) {
  const { result } = await params;
  if (!Object.hasOwn(TEXTS, result)) notFound();
  const { title, text } = TEXTS[result];

  return (
    <main className="flex min-h-screen flex-col items-center justify-center bg-paper px-6 py-24 text-center text-ink-900">
      <h1 className="text-3xl font-bold tracking-tight sm:text-4xl">{title}</h1>
      <p className="mt-4 max-w-md text-base text-ink-600">{text}</p>
    </main>
  );
}
