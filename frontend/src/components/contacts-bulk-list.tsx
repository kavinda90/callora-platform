import Link from "next/link";

type Contact = {
 id: string;
 businessName: string;
 phone: string;
 email: string | null;
 address: string | null;
 createdAt: string;
};

export function ContactsBulkList({ contacts }: { contacts: Contact[] }) {
 return (
 <div className="overflow-x-auto">
 <table className="min-w-full">
 <thead>
 <tr className="border-b border-ink-200 text-left text-xs font-bold uppercase tracking-wider text-ink-700 ">
 <th className="px-4 py-3">Business</th>
 <th className="px-4 py-3">Phone</th>
 <th className="px-4 py-3">Email</th>
 <th className="px-4 py-3">Address</th>
 <th className="px-4 py-3">Added</th>
 </tr>
 </thead>
 <tbody className="divide-y divide-ink-200 ">
 {contacts.map((c) => (
 <tr
 key={c.id}
 className="text-sm hover:bg-lightPrimary "
 >
 <td className="px-4 py-3">
 <Link
 href={`/contacts/${c.id}`}
 className="font-bold text-ink-900 hover:text-red-600 "
 >
 {c.businessName}
 </Link>
 </td>
 <td className="px-4 py-3 text-ink-700 ">{c.phone}</td>
 <td className="px-4 py-3 text-ink-700 ">{c.email || "—"}</td>
 <td className="px-4 py-3 text-ink-700 ">{c.address || "—"}</td>
 <td className="px-4 py-3 text-ink-700">
 {new Date(c.createdAt).toLocaleDateString()}
 </td>
 </tr>
 ))}
 </tbody>
 </table>
 </div>
 );
}
