export function formatPct(rate: number | null | undefined): string {
 if (rate == null || isNaN(rate)) return "—";
 return `${(rate * 100).toFixed(1)}%`;
}

export const STATUS_STYLES: Record<string, string> = {
 DRAFT: "bg-ink-100 text-ink-700 ring-1 ring-ink-200 ",
 SCHEDULED: "bg-amber-50 text-amber-700 ring-1 ring-amber-200 ",
 SENDING: "bg-red-50 text-red-500 ring-1 ring-red-200 ",
 SENT: "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200 ",
 PAUSED: "bg-orange-50 text-orange-700 ring-1 ring-orange-200 ",
 FAILED: "bg-red-50 text-red-700 ring-1 ring-red-200 ",
};

export function statusBadge(status: string) {
 return STATUS_STYLES[status] || STATUS_STYLES.DRAFT;
}
