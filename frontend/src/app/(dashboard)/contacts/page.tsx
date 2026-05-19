import Link from "next/link";
import { getContacts } from "@/app/actions/contacts";
import { Card } from "@/components/ui/card";
import { MdContacts, MdSearch } from "react-icons/md";
import { ContactsBulkList } from "@/components/contacts-bulk-list";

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
 All businesses you&apos;ve reached out to.
 </p>
 </div>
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
 <button
 type="submit"
 className="rounded-xl bg-red-500 px-4 py-2.5 text-sm font-bold text-white hover:bg-red-600"
 >
 Search
 </button>
 {q ? (
 <Link
 href="/contacts"
 className="rounded-xl border border-ink-200 px-4 py-2.5 text-sm font-medium text-ink-900 hover:bg-ink-50 "
 >
 Clear
 </Link>
 ) : null}
 </form>

 {error ? (
 <div className="rounded-xl bg-red-100 px-4 py-3 text-sm text-red-600 ">
 {error}
 </div>
 ) : contacts.length === 0 ? (
 <div className="flex flex-col items-center justify-center py-16 text-center">
 <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-full bg-lightPrimary ">
 <MdContacts className="h-7 w-7 text-ink-700 " />
 </div>
 <p className="mb-1 text-base font-bold text-ink-900 ">
 {q ? "No contacts match your search" : "No contacts yet"}
 </p>
 <p className="mb-5 text-sm text-ink-700">
 {q
 ? "Try a different name or phone number."
 : "Contacts are auto-created when you import leads or run campaigns."}
 </p>
 {!q ? (
 <Link
 href="/campaigns/new"
 className="text-sm font-bold text-red-500 hover:text-red-600"
 >
 Start a campaign →
 </Link>
 ) : null}
 </div>
 ) : (
 <ContactsBulkList contacts={contacts} />
 )}
 </Card>
 </div>
 </div>
 );
}
