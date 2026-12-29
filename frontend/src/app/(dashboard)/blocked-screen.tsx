import { Suspense } from "react";
import { CircleAlert, ExternalLink } from "lucide-react";
import { getOwed, type BlockedStatus, type OwedInvoice } from "@/app/actions/billing-status";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { getPlanStatus } from "@/app/actions/plan";
import BlockedActions from "./blocked-actions";
import DataFold from "./data-fold";
import ChooseAfterTrial from "./choose-after-trial";
import ClosedScreen from "./settings/data/closed-screen";
import DataView from "./settings/data/data-view";

/**
 * Stands in for the whole dashboard when the account is overdue or suspended, or
 * the free trial is over (CAL-076).
 * (CAL-071) Rendered by the layout, never redirected to, so it can't loop.
 */
export default function BlockedScreen({
  status,
  trialEnded = false,
  dataOf = null,
  dataUnknown = false,
}: {
  status: BlockedStatus;
  trialEnded?: boolean;
  /** The organisation's name, for an admin: they can download or delete its data. */
  dataOf?: string | null;
  /** We couldn't check whether this is an admin. */
  dataUnknown?: boolean;
}) {
  const overdue = status === "PAST_DUE" && !trialEnded;

  return (
    <ClosedScreen>
      <Card extra="p-6">
        <CircleAlert aria-hidden className="h-6 w-6 text-ink-500" />
        <h1 className="mt-3 text-2xl font-bold text-ink-900">
          {trialEnded ? "Your free trial has ended" : overdue ? "Your payment is overdue" : "Your account is suspended"}
        </h1>
        <p className="mt-2 text-sm text-ink-700">
          {trialEnded
            ? "Your data is safe. Choose a plan to go on. Your campaigns stay paused until you start them."
            : overdue
            ? "Your organisation's account is past due, so the dashboard is paused for now."
            : "Your organisation's account has been suspended, so the dashboard is not available. Email us and we will look into it with you."}
        </p>

        {/* Its own boundary: a slow Stripe never hides sign out or our address. */}
        {overdue && (
          <Suspense
            fallback={
              <div role="status" className="mt-6 space-y-3">
                <p className="text-sm text-ink-500">Checking what you owe...</p>
                <Skeleton className="h-16 w-full" />
              </div>
            }
          >
            <OwedSection />
          </Suspense>
        )}

        {trialEnded && (
          <Suspense fallback={<Skeleton className="mt-6 h-40 w-full" />}>
            <PlanSection />
          </Suspense>
        )}

        <p className="mt-6 border-t border-ink-200 pt-4 text-sm text-ink-700">
          {dataOf
            ? "To reach a person, email "
            : dataUnknown
            ? "To export or delete your organisation's data, reload this page. To reach a person, email "
            : "To reach a person, email us. Only an admin can export or delete your organisation's data. "}
          <a className="font-medium underline" href="mailto:hello@callora.ai">
            hello@callora.ai
          </a>
          {(dataOf || dataUnknown) && "."}
        </p>
      </Card>
      {dataOf && (
        <DataFold>
          <DataView orgName={dataOf} />
        </DataFold>
      )}
    </ClosedScreen>
  );
}

async function PlanSection() {
  const plan = await getPlanStatus();
  const choices = plan && !plan.current ? plan.choices : [];
  if (choices.length) return <ChooseAfterTrial choices={choices} />;
  return (
    <p className="mt-6 text-sm font-medium text-ink-900">
      Ask an admin of your organisation to sign in and choose a plan. If you are an admin, please try again in a few
      minutes.
    </p>
  );
}

async function OwedSection() {
  const owed = await getOwed();

  if (owed.kind === "not-admin") {
    return (
      <p className="mt-6 text-sm font-medium text-ink-900">
        Ask an admin of your organisation to sign in and sort out the payment. Only an admin can
        see and pay what is owed.
      </p>
    );
  }

  return (
    <div className="mt-6 space-y-4">
      {owed.kind === "unavailable" ? (
        <p role="alert" className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
          We couldn&apos;t check what you owe just now. This doesn&apos;t mean there is nothing to
          pay. Please try again in a few minutes.
        </p>
      ) : owed.invoices.length === 0 ? (
        <p className="text-sm text-ink-700">
          We found no unpaid invoice for your organisation. Please email us and we will help you get
          back in.
        </p>
      ) : (
        <Invoices invoices={owed.invoices} hasMore={owed.hasMore} />
      )}
      <BlockedActions />
    </div>
  );
}

function Invoices({ invoices, hasMore }: { invoices: OwedInvoice[]; hasMore: boolean }) {
  return (
    <section aria-labelledby="unpaid-invoices">
      <h2 id="unpaid-invoices" className="text-base font-semibold text-ink-900">
        Unpaid invoices
      </h2>
      <p className="mt-1 text-sm text-ink-700">
        Pay opens Stripe in a new tab. When you are done, come back here and choose &quot;I&apos;ve
        paid, check again&quot;.
      </p>
      <ul className="mt-3 divide-y divide-ink-200 rounded-lg border border-ink-200">
        {invoices.map((invoice) => (
          <li key={invoice.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
            <div>
              <p className="font-semibold text-ink-900">
                {formatAmount(invoice.amountRemaining, invoice.currency)}
              </p>
              <p className="text-xs text-ink-500">
                {invoice.number ? `Invoice ${invoice.number}, ` : "Invoice "}
                dated {formatDate(invoice.createdAt)}
              </p>
            </div>
            {invoice.payUrl ? (
              <Button asChild size="sm">
                <a href={invoice.payUrl} target="_blank" rel="noopener noreferrer">
                  Pay <ExternalLink aria-hidden />
                </a>
              </Button>
            ) : (
              <p className="text-xs text-ink-700">Email us to pay this one.</p>
            )}
          </li>
        ))}
      </ul>
      {hasMore && (
        <p className="mt-2 text-sm text-ink-700">
          There are more unpaid invoices than shown here. Choose &quot;Manage card and
          invoices&quot; to see the rest.
        </p>
      )}
    </section>
  );
}

// Stripe's currencies that don't have 100 units in one.
const ZERO_DECIMAL = new Set(
  "BIF CLP DJF GNF JPY KMF KRW MGA PYG RWF VND VUV XAF XOF XPF".split(" ")
);
const THREE_DECIMAL = new Set("BHD JOD KWD OMR TND".split(" "));

function formatAmount(smallestUnit: number, currency: string): string {
  const code = currency.toUpperCase();
  const perUnit = ZERO_DECIMAL.has(code) ? 1 : THREE_DECIMAL.has(code) ? 1000 : 100;
  const amount = smallestUnit / perUnit;
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: code }).format(amount);
  } catch {
    return `${amount} ${code}`;
  }
}

function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "an unknown date";
  return new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: "UTC" }).format(date);
}
