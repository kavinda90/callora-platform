import { unstable_rethrow } from "next/navigation";
import Link from "next/link";
import { getContact, getContactTimeline } from "@/app/actions/contacts";
import { Card } from "@/components/ui/card";
import { MdArrowBack } from "react-icons/md";
import { ContactActions } from "@/components/contact-actions";
import { NoteForm } from "@/components/note-form";
import { Timeline } from "@/components/timeline/timeline";

export default async function ContactDetailPage({
 params,
}: {
 params: Promise<{ id: string }>;
}) {
 const { id } = await params;
 let contact: any = null;
 let error: string | null = null;
 let timeline: any = null;

 try {
 contact = await getContact(id);
 try {
 timeline = await getContactTimeline(id);
 } catch (err) {
  unstable_rethrow(err);
 }
 } catch (err: any) {
  unstable_rethrow(err);
 error = err.message || "Failed to load contact.";
 }

 return (
 <div>
 <div className="mt-3">
 <Link
 href="/contacts"
 className="inline-flex items-center gap-1 text-sm font-medium text-red-500 hover:text-red-600"
 >
 <MdArrowBack className="h-4 w-4" />
 Back to contacts
 </Link>
 </div>

 <div className="mt-3">
 <Card extra="p-6">
 {error ? (
 <p className="text-sm text-red-600">{error}</p>
 ) : !contact ? (
 <p className="text-sm text-ink-700">Loading...</p>
 ) : (
 <>
 <div className="flex flex-wrap items-start justify-between gap-3">
 <h1 className="text-2xl font-bold text-ink-900 ">
 {contact.businessName}
 </h1>
 <div>
 <ContactActions mode="edit" contact={contact} />
 </div>
 </div>
 <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
 <Field label="Phone" value={contact.phone} />
 <Field label="Email" value={contact.email || "—"} />
 <Field
 label="Address"
 value={contact.address || "—"}
 full
 />
 </div>

 <div className="mt-6 grid grid-cols-1 gap-4 md:grid-cols-3">
 <Stat label="Leads" value={contact.leads?.length || 0} />
 <Stat label="Deals" value={contact.deals?.length || 0} />
 <Stat label="Tasks" value={contact.tasks?.length || 0} />
 </div>

 <div className="mt-8">
 <h2 className="mb-3 text-lg font-bold text-ink-900 ">Activity</h2>
 <NoteForm contactId={contact.id} />
 {timeline ? (
 <>
 <Timeline events={timeline.events} />
 {timeline.hasMore && <p className="mt-3 text-xs text-ink-500">Only the latest 50 entries are shown.</p>}
 </>
 ) : (
 <p className="text-sm text-red-600">The history couldn&apos;t be loaded. Please reload the page.</p>
 )}
 </div>
 </>
 )}
 </Card>
 </div>
 </div>
 );
}

function Field({
 label,
 value,
 full = false,
}: {
 label: string;
 value: string;
 full?: boolean;
}) {
 return (
 <div className={full ? "md:col-span-2" : ""}>
 <p className="text-xs font-bold uppercase tracking-wide text-ink-700">
 {label}
 </p>
 <p className="mt-1 text-base font-medium text-ink-900 ">
 {value}
 </p>
 </div>
 );
}

function Stat({ label, value }: { label: string; value: number }) {
 return (
 <div className="rounded-xl bg-lightPrimary p-4 ">
 <p className="text-xs font-bold uppercase tracking-wide text-ink-700">
 {label}
 </p>
 <p className="mt-1 text-2xl font-bold text-ink-900 ">
 {value}
 </p>
 </div>
 );
}
