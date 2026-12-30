import { personName } from "@/lib/person-name";
import { unstable_rethrow } from "next/navigation";
import { fetchWithAuth } from "@/lib/api";
import { format } from "date-fns";
import Link from "next/link";
import { TaskActions } from "@/components/task-actions";
import { Button } from "@/components/ui/button";
import { ListChecks } from "lucide-react";

export default async function TasksPage() {
 let tasks: any[] = [];
 try {
 tasks = await fetchWithAuth("/tasks");
 } catch (err) {
  unstable_rethrow(err);
 return (
 <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 ">
 Failed to load tasks. Please refresh the page.
 </div>
 );
 }

 const open = tasks.filter((t) => !t.completed);
 const done = tasks.filter((t) => t.completed);

 return (
 <div className="space-y-6">
 <div className="flex items-center justify-between">
 <div>
 <h1 className="text-2xl font-semibold text-ink-900 ">Tasks</h1>
 <p className="mt-1 text-sm text-ink-500 ">
 {open.length} open · {done.length} completed
 </p>
 <p className="mt-1 text-xs text-ink-500">
 A task says so if someone must not be called. Do-not-call lists that you uploaded aren&apos;t checked here.
 </p>
 </div>
 <TaskActions mode="create" />
 </div>

 {tasks.length === 0 ? (
 <div className="rounded-2xl border border-dashed border-ink-200 bg-white px-6 py-12 text-center">
 <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-red-50 text-red-500">
 <ListChecks className="h-6 w-6" />
 </div>
 <h2 className="font-sans text-lg font-semibold text-ink-900">No tasks yet</h2>
 <p className="mx-auto mt-2 max-w-[40ch] text-sm text-ink-500">
 Tasks are created by follow-up automations and from the contact detail page.
 </p>
 <Button asChild className="mt-5">
 <Link href="/follow-ups">Configure follow-ups</Link>
 </Button>
 <p className="mt-3 text-xs text-ink-400">
 <Link href="/contacts" className="text-red-500 hover:underline">
 View contacts
 </Link>
 </p>
 </div>
 ) : (
 <>
 {/* Open tasks */}
 <div className="bg-white border border-ink-200 rounded-xl overflow-hidden">
 <div className="px-6 py-3 bg-ink-50 border-b border-ink-100 ">
 <h2 className="text-xs font-semibold text-ink-500 uppercase tracking-wide">Open</h2>
 </div>
 {open.length === 0 ? (
 <div className="px-6 py-10 text-center">
 <p className="text-sm text-ink-400 ">No open tasks. Great job!</p>
 </div>
 ) : (
 <div className="divide-y divide-ink-100 ">
 {open.map((task) => (
 <TaskRow key={task.id} task={task} />
 ))}
 </div>
 )}
 </div>

 {/* Completed tasks */}
 {done.length > 0 && (
 <div className="bg-white border border-ink-200 rounded-xl overflow-hidden">
 <div className="px-6 py-3 bg-ink-50 border-b border-ink-100 ">
 <h2 className="text-xs font-semibold text-ink-500 uppercase tracking-wide">Completed</h2>
 </div>
 <div className="divide-y divide-ink-100 ">
 {done.map((task) => (
 <TaskRow key={task.id} task={task} />
 ))}
 </div>
 </div>
 )}
 </>
 )}
 </div>
 );
}

function TaskRow({ task }: { task: any }) {
 const isOverdue = task.dueDate && !task.completed && new Date(task.dueDate) < new Date();

 return (
 <div className="flex items-start gap-4 px-6 py-4 hover:bg-ink-50 transition-colors">
 <TaskActions mode="toggle" taskId={task.id} completed={task.completed} />
 <div className="flex-1 min-w-0">
 <p className={`text-sm font-medium ${task.completed ? "line-through text-ink-400 " : "text-ink-900 "}`}>
 {task.title}
 </p>
 {task.doNotCall && (
 <p className="mt-1 text-xs font-semibold text-red-600">Don&apos;t call: they are marked do-not-call.</p>
 )}
 {task.phoneUnclear && !task.doNotCall && !task.completed && (
 <p className="mt-1 text-xs text-amber-700">A phone number of theirs can&apos;t be read, so it wasn&apos;t checked against do-not-call lists.</p>
 )}
 <div className="flex items-center gap-3 mt-1 flex-wrap">
 {task.dueDate && (
 <span className={`text-xs ${isOverdue ? "text-red-500 font-medium" : "text-ink-400 "}`}>
 {isOverdue ? "Overdue · " : "Due "}
 {format(new Date(task.dueDate), "MMM d, yyyy")}
 </span>
 )}
 {task.assignedTo && (
 <span className="text-xs text-ink-400 ">
 → {personName(task.assignedTo)}
 </span>
 )}
 {task.contact && (
 <Link
 href={`/contacts/${task.contact.id}`}
 className="text-xs text-red-500 hover:text-red-600 "
 >
 {task.contact.businessName}
 </Link>
 )}
 </div>
 {task.description && (
 <p className="text-xs text-ink-500 mt-0.5 whitespace-pre-line">{task.description}</p>
 )}
 </div>
 <TaskActions mode="delete" taskId={task.id} />
 </div>
 );
}
