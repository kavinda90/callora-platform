"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { fetchWithAuth } from "@/lib/api";
import { MdPerson } from "react-icons/md";
import { ConfirmationModal } from "./confirmation-modal";

interface TeamMember {
 id: string;
 name?: string;
 email: string;
 role: string;
 createdAt: string;
}

const ROLES = ["ADMIN", "MEMBER", "VIEWER"] as const;

const ROLE_STYLES: Record<string, string> = {
 ADMIN: "bg-brand-50 text-red-500 ",
 MEMBER: "bg-horizonBlue-100 text-horizonBlue-600 ",
 VIEWER: "bg-lightPrimary text-ink-700 ",
};

async function updateRole(userId: string, role: string) {
 return fetchWithAuth(`/settings/team/${userId}/role`, {
 method: "PATCH",
 body: JSON.stringify({ role }),
 });
}

export function TeamManager({
 team,
 currentUserId,
}: {
 team: TeamMember[];
 currentUserId: string;
}) {
 const router = useRouter();
 const [loading, setLoading] = useState<string | null>(null);
 const [error, setError] = useState("");
 const [demotion, setDemotion] = useState<{ member: TeamMember; role: string } | null>(null);

 async function handleRoleChange(userId: string, role: string) {
 setLoading(userId);
 setError("");
 try {
 await updateRole(userId, role);
 router.refresh();
 } catch (err: unknown) {
 setError(err instanceof Error ? err.message : "Failed to update role");
 } finally {
 setLoading(null);
 }
 }

 if (team.length === 0) {
 return (
 <div className="flex flex-col items-center justify-center rounded-xl bg-lightPrimary py-10 text-center ">
 <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-white ">
 <MdPerson className="h-6 w-6 text-ink-700 " />
 </div>
 <p className="text-sm font-bold text-ink-900 ">
 No team members yet
 </p>
 <p className="mt-1 text-xs text-ink-700">
 You&apos;re the only one here.
 </p>
 </div>
 );
 }

 return (
 <div className="space-y-3">
 {error ? (
 <div className="rounded-xl bg-red-100 px-4 py-3 text-sm text-red-600 ">
 {error}
 </div>
 ) : null}

 <ConfirmationModal
 isOpen={demotion !== null}
 onClose={() => setDemotion(null)}
 onConfirm={() => {
 if (demotion) handleRoleChange(demotion.member.id, demotion.role);
 setDemotion(null);
 }}
 title="Remove admin access?"
 message={`${demotion?.member.name || demotion?.member.email || "This person"} will be signed out. The API keys they created stop working at once, so any tool that uses one stops until an admin creates a new key. Your Zapier address is replaced too, so Zapier has to be connected again. Webhooks they added keep sending: check your webhook list.`}
 confirmText="Remove admin access"
 danger
 />

 <div className="overflow-hidden rounded-xl border border-ink-200 ">
 <table className="min-w-full">
 <thead className="bg-lightPrimary ">
 <tr className="text-left text-xs font-bold uppercase tracking-wider text-ink-700">
 <th className="px-5 py-3">Member</th>
 <th className="px-5 py-3">Joined</th>
 <th className="px-5 py-3 text-right">Role</th>
 </tr>
 </thead>
 <tbody className="divide-y divide-ink-200 bg-white ">
 {team.map((member) => {
 const isYou = member.id === currentUserId;
 return (
 <tr key={member.id} className="text-sm">
 <td className="px-5 py-4">
 <div className="flex items-center gap-3">
 <div className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-full bg-gradient-to-b from-brandLinear to-brand-500 font-bold text-white">
 {(member.name || member.email).charAt(0).toUpperCase()}
 </div>
 <div className="min-w-0">
 <p className="truncate font-bold text-ink-900 ">
 {member.name || member.email}
 {isYou ? (
 <span className="ml-1.5 text-xs font-medium text-ink-500">
 (you)
 </span>
 ) : null}
 </p>
 {member.name ? (
 <p className="truncate text-xs text-ink-700">
 {member.email}
 </p>
 ) : null}
 </div>
 </div>
 </td>
 <td className="px-5 py-4 text-ink-700 ">
 {new Date(member.createdAt).toLocaleDateString()}
 </td>
 <td className="px-5 py-4 text-right">
 {isYou ? (
 <span
 className={
 "inline-block rounded-full px-3 py-1 text-xs font-bold " +
 ROLE_STYLES[member.role]
 }
 >
 {member.role}
 </span>
 ) : (
 <select
 value={member.role}
 disabled={loading === member.id}
 onChange={(e) => {
 const role = e.target.value;
 if (member.role === "ADMIN" && role !== "ADMIN") setDemotion({ member, role });
 else handleRoleChange(member.id, role);
 }}
 className="rounded-xl border border-ink-200 bg-white px-3 py-2 text-sm font-medium text-ink-900 outline-none focus:border-red-500 disabled:opacity-50 "
 >
 {ROLES.map((r) => (
 <option key={r} value={r}>
 {r}
 </option>
 ))}
 </select>
 )}
 </td>
 </tr>
 );
 })}
 </tbody>
 </table>
 </div>
 </div>
 );
}
