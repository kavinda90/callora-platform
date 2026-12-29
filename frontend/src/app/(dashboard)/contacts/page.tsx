import { unstable_rethrow } from "next/navigation";
import Link from "next/link";
import { getContacts } from "@/app/actions/contacts";
import { Card } from "@/components/ui/card";
import { MdContacts, MdSearch } from "react-icons/md";
import { ContactsBulkList } from "@/components/contacts-bulk-list";
import { ContactActions } from "@/components/contact-actions";
import { Button } from "@/components/ui/button";
import { Contact as ContactIcon } from "lucide-react";

type Contact = {
 id: string;
 businessName: string;
 phone: string;
 email: string | null;
 address: string | null;
 createdAt: string;
};

export default async function ContactsPage({
 searchParams,
}: {
 searchParams: Promise<{ q?: string }>;
}) {
 const { q } = await searchParams;
 let contacts: Contact[] = [];
 let error: string | null = null;

 try {
 contacts = await getContacts(q);
 } catch (err: any) {
  unstable_rethrow(err);
 error = err.message || "Failed to load contacts.";
 }

 return (
 <div>
 <div className="mt-3 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
 <div>
 <h1 className="text-2xl font-bold text-ink-900 ">
 Contacts
 </h1>
 <p className="mt-1 text-sm text-ink-700">
 The businesses you&apos;re in touch with.
 </p>
 </div>
 <ContactActions mode="create" />
 </div>

 <div className="mt-5">
 <Card extra="p-6">
 <form className="mb-5 flex items-center gap-2">
 <div className="flex h-12 flex-1 items-center rounded-xl bg-lightPrimary px-3 ">
 <MdSearch className="h-5 w-5 text-ink-700 " />
 <input
 name="q"
 type="text"
 defaultValue={q || ""}
 placeholder="Search by business name or phone..."
 className="ml-2 h-full w-full bg-transparent text-sm text-ink-900 outline-none placeholder:text-ink-500 "
 />
 </div>
 <Button type="submit">
 Search
 </Button>
 {q ? (
 <Button asChild variant="outline">
 <Link href="/contacts">
 Clear
 </Link>
 </Button>
 ) : null}
 </form>

 {error ? (
 <div className="rounded-xl bg-red-100 px-4 py-3 text-sm text-red-600 ">
 {error}
 </div>
 ) : contacts.length === 0 ? (
 q ? (
 <div className="flex flex-col items-center justify-center py-16 text-center">
 <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-full bg-lightPrimary ">
 <MdContacts className="h-7 w-7 text-ink-700 " />
 </div>
 <p className="mb-1 text-base font-bold text-ink-900 ">
 No contacts match your search
 </p>
 <p className="mb-5 text-sm text-ink-700">
 Try a different name or phone number.
 </p>
 </div>
 ) : (
 <div className="rounded-2xl border border-dashed border-ink-200 bg-white px-6 py-12 text-center">
 <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-red-50 text-red-500">
 <ContactIcon className="h-6 w-6" />
 </div>
 <h2 className="font-sans text-lg font-semibold text-ink-900">No contacts yet</h2>
 <p className="mx-auto mt-2 max-w-[40ch] text-sm text-ink-500">
 A contact keeps the calls, notes, tasks and deals of one business together.
 </p>
 <Button asChild className="mt-5">
 <Link href="/campaigns/new">Run a campaign</Link>
 </Button>
 </div>
 )
 ) : (
 <ContactsBulkList contacts={contacts} />
 )}
 </Card>
 </div>
 </div>
 );
}
