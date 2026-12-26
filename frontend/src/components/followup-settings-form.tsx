"use client";

import { unstable_rethrow } from "next/navigation";
import { useState } from "react";
import toast from "react-hot-toast";
import { updateFollowUpSettings } from "@/app/actions/campaign";
import { Button } from "@/components/ui/button";

interface Campaign {
 id: string;
 name: string;
 type: string;
 status: string;
 maxRetryAttempts: number;
 retryDelayHours: number;
 followUpDelayDays: number;
}

interface FollowUpSettingsFormProps {
 campaign: Campaign;
}

const inputCls = "w-20 rounded-lg border border-ink-200 bg-white px-3 py-1.5 text-sm text-ink-900 focus:outline-none focus:ring-2 focus:ring-red-500 focus:border-transparent";

export function FollowUpSettingsForm({ campaign }: FollowUpSettingsFormProps) {
 const [maxRetry, setMaxRetry] = useState(campaign.maxRetryAttempts);
 const [retryDelay, setRetryDelay] = useState(campaign.retryDelayHours);
 const [followUpDelay, setFollowUpDelay] = useState(campaign.followUpDelayDays);
 const [saving, setSaving] = useState(false);
 const [saved, setSaved] = useState(false);

 const isDirty =
 maxRetry !== campaign.maxRetryAttempts ||
 retryDelay !== campaign.retryDelayHours ||
 followUpDelay !== campaign.followUpDelayDays;

 async function handleSave() {
 setSaving(true);
 setSaved(false);
 try {
 await updateFollowUpSettings(campaign.id, {
 // Only what changed: an old value outside today's limits must not block the rest.
 ...(maxRetry !== campaign.maxRetryAttempts && { maxRetryAttempts: maxRetry }),
 ...(retryDelay !== campaign.retryDelayHours && { retryDelayHours: retryDelay }),
 ...(followUpDelay !== campaign.followUpDelayDays && { followUpDelayDays: followUpDelay }),
 });
 setSaved(true);
 toast.success(`Saved settings for "${campaign.name}"`);
 setTimeout(() => setSaved(false), 2000);
 } catch (error: unknown) {
 unstable_rethrow(error);
 toast.error("Failed to save: " + (error instanceof Error ? error.message : "Unknown error"));
 } finally {
 setSaving(false);
 }
 }

 function handleReset() {
 setMaxRetry(campaign.maxRetryAttempts);
 setRetryDelay(campaign.retryDelayHours);
 setFollowUpDelay(campaign.followUpDelayDays);
 }

 return (
 <div className="bg-white border border-ink-200 rounded-xl overflow-hidden">
 {/* Campaign header */}
 <div className="flex items-center justify-between px-6 py-4 border-b border-ink-100 bg-ink-50 ">
 <div className="flex items-center gap-3">
 <span className="text-sm font-semibold text-ink-900 ">{campaign.name}</span>
 <span className={`inline-flex items-center rounded-md px-2 py-0.5 text-xs font-medium ring-1 ${
 campaign.type === "CSV"
 ? "bg-emerald-50 text-emerald-700 ring-emerald-200 "
 : "bg-violet-50 text-violet-700 ring-violet-200 "
 }`}>
 {campaign.type === "CSV" ? "CSV Import" : "AI Leads"}
 </span>
 <span className="text-xs text-ink-400 ">{campaign.status}</span>
 </div>

 <div className="flex items-center gap-2">
 {isDirty && (
 <Button
 onClick={handleReset}
 variant="ghost"
 size="sm"
 >
 Reset
 </Button>
 )}
 <Button
 onClick={handleSave}
 disabled={saving || !isDirty}
 size="sm"
 className={saved ? "bg-emerald-600 hover:bg-emerald-600" : ""}
 >
 {saving ? (
 <>
 <svg className="animate-spin h-3 w-3" fill="none" viewBox="0 0 24 24">
 <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
 <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
 </svg>
 Saving...
 </>
 ) : saved ? (
 <>
 <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
 <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
 </svg>
 Saved
 </>
 ) : (
 "Save"
 )}
 </Button>
 </div>
 </div>

 {/* Settings fields */}
 <div className="grid grid-cols-3 divide-x divide-ink-100 ">
 {/* Max Retries */}
 <div className="px-6 py-5">
 <label className="block text-xs font-semibold text-ink-500 uppercase tracking-wide mb-1">
 Max Retry Attempts
 </label>
 <p className="text-xs text-ink-400 mb-3">
 How many times to retry a no-answer or voicemail lead before stopping.
 </p>
 <div className="flex items-center gap-2">
 <input
 type="number"
 min={0}
 max={10}
 value={maxRetry}
 onChange={(e) => setMaxRetry(Number(e.target.value))}
 className={inputCls}
 />
 <span className="text-sm text-ink-400 ">attempts</span>
 </div>
 {maxRetry === 0 && (
 <p className="mt-2 text-xs text-amber-600 ">With 0, no new retries are scheduled.</p>
 )}
 </div>

 {/* Retry Delay */}
 <div className="px-6 py-5">
 <label className="block text-xs font-semibold text-ink-500 uppercase tracking-wide mb-1">
 Retry Delay
 </label>
 <p className="text-xs text-ink-400 mb-3">
 Hours to wait before calling back a no-answer or voicemail lead.
 </p>
 <div className="flex items-center gap-2">
 <input
 type="number"
 min={1}
 max={168}
 value={retryDelay}
 onChange={(e) => setRetryDelay(Number(e.target.value))}
 className={inputCls}
 />
 <span className="text-sm text-ink-400 ">
 {retryDelay === 1 ? "hour" : retryDelay < 24 ? `hours` : `hours (${(retryDelay / 24).toFixed(1)}d)`}
 </span>
 </div>
 </div>

 {/* Follow-Up Delay */}
 <div className="px-6 py-5">
 <label className="block text-xs font-semibold text-ink-500 uppercase tracking-wide mb-1">
 Follow-Up Delay
 </label>
 <p className="text-xs text-ink-400 mb-3">
 Days to wait before calling back a qualified (interested) lead.
 </p>
 <div className="flex items-center gap-2">
 <input
 type="number"
 min={1}
 max={90}
 value={followUpDelay}
 onChange={(e) => setFollowUpDelay(Number(e.target.value))}
 className={inputCls}
 />
 <span className="text-sm text-ink-400 ">{followUpDelay === 1 ? "day" : "days"}</span>
 </div>
 </div>
 </div>

 {/* Visual summary */}
 <div className="px-6 py-3 border-t border-ink-100 bg-ink-50 ">
 <p className="text-xs text-ink-400 ">
 <span className="font-medium text-ink-500 ">Logic: </span>
 No answer → retry up to{" "}
 <span className="font-medium text-amber-600 ">{maxRetry}×</span>, every{" "}
 <span className="font-medium text-amber-600 ">{retryDelay}h</span>.
 {" "}Interested lead → follow-up after{" "}
 <span className="font-medium text-violet-600 ">{followUpDelay} day{followUpDelay !== 1 ? "s" : ""}</span>.
 {" "}Not interested → stop.
 </p>
 </div>
 </div>
 );
}
