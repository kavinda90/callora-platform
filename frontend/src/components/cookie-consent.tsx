"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";

const STORAGE_KEY = "callora.cookieConsent.v1";

export default function CookieConsent() {
 const [visible, setVisible] = useState(false);

 useEffect(() => {
 try {
 if (!localStorage.getItem(STORAGE_KEY)) setVisible(true);
 } catch {
 // localStorage blocked; render banner anyway
 setVisible(true);
 }
 }, []);

 const accept = () => {
 try {
 localStorage.setItem(STORAGE_KEY, JSON.stringify({ accepted: true, ts: Date.now() }));
 } catch {}
 setVisible(false);
 };

 const decline = () => {
 try {
 localStorage.setItem(STORAGE_KEY, JSON.stringify({ accepted: false, ts: Date.now() }));
 } catch {}
 setVisible(false);
 };

 if (!visible) return null;

 return (
 <div
 role="dialog"
 aria-label="Cookie consent"
 className="fixed bottom-4 left-4 right-4 md:left-auto md:right-6 md:bottom-6 md:max-w-md z-50 bg-white border border-ink-200 rounded-lg shadow-lg p-4"
 >
 <p className="text-sm text-ink-700 ">
 We use a small number of cookies to keep you signed in and to understand how Callora is used.
 See our{" "}
 <Link href="/privacy" className="underline text-red-500 ">
 privacy policy
 </Link>
 .
 </p>
 <div className="mt-3 flex gap-2 justify-end">
 <Button variant="outline" size="sm" onClick={decline}>
 Decline
 </Button>
 <Button size="sm" onClick={accept}>
 Accept
 </Button>
 </div>
 </div>
 );
}
