"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { format } from "date-fns";
import { createTask, completeTask, deleteTask } from "@/app/actions/tasks";
import { Button } from "@/components/ui/button";

interface Task {
 id: string;
 title: string;
 description?: string;
 dueDate?: string;
 completed: boolean;
 assignedTo?: { id: string; name?: string; email: string };
}

interface TaskWidgetProps {
 tasks: Task[];
 contactId: string;
}

const inputCls = "w-full rounded-lg border border-ink-200 bg-white px-3 py-1.5 text-sm text-ink-900 placeholder:text-ink-400 focus:border-red-500 focus:outline-none focus:ring-1 focus:ring-red-500";

export function TaskWidget({ tasks, contactId }: TaskWidgetProps) {
 const [showForm, setShowForm] = useState(false);
 const [title, setTitle] = useState("");
 const [dueDate, setDueDate] = useState("");
 const [loading, setLoading] = useState(false);
 const router = useRouter();

 async function handleCreate(e: React.FormEvent) {
 e.preventDefault();
 if (!title.trim()) return;
 setLoading(true);
 try {
 await createTask({
 title,
 dueDate: dueDate ? new Date(dueDate).toISOString() : undefined,
 contactId,
 });
 setTitle("");
 setDueDate("");
 setShowForm(false);
 router.refresh();
 } finally {
 setLoading(false);
 }
 }

 async function handleToggle(taskId: string) {
 await completeTask(taskId);
 router.refresh();
 }

 async function handleDelete(taskId: string) {
 await deleteTask(taskId);
 router.refresh();
 }

 const open = tasks.filter((t) => !t.completed);
 const done = tasks.filter((t) => t.completed);

 return (
 <div className="space-y-3">
 {/* Open tasks */}
 {open.map((task) => (
 <div key={task.id} className="flex items-start gap-2 group">
 <Button
 type="button"
 aria-label="Complete task"
 variant="outline"
 size="icon"
 onClick={() => handleToggle(task.id)}
 className="w-4 h-4 min-w-0 p-0 flex-shrink-0 mt-0.5 hover:border-red-500"
 />
 <div className="flex-1 min-w-0">
 <p className="text-sm text-ink-900 ">{task.title}</p>
 {task.dueDate && (
 <p className="text-xs text-ink-400 mt-0.5">
 Due {format(new Date(task.dueDate), "MMM d")}
 </p>
 )}
 </div>
 <Button
 onClick={() => handleDelete(task.id)}
 variant="ghost"
 size="icon"
 aria-label="Delete task"
 className="h-6 w-6 opacity-0 group-hover:opacity-100"
 >
 ×
 </Button>
 </div>
 ))}

 {/* Completed tasks (collapsed) */}
 {done.length > 0 && (
 <p className="text-xs text-ink-400 ">{done.length} completed task{done.length !== 1 ? "s" : ""}</p>
 )}

 {/* Empty */}
 {tasks.length === 0 && !showForm && (
 <p className="text-xs text-ink-400 ">No tasks yet.</p>
 )}

 {/* Add task form */}
 {showForm ? (
 <form onSubmit={handleCreate} className="space-y-2">
 <input
 value={title}
 onChange={(e) => setTitle(e.target.value)}
 placeholder="Task title"
 autoFocus
 className={inputCls}
 />
 <input
 type="date"
 value={dueDate}
 onChange={(e) => setDueDate(e.target.value)}
 className={inputCls}
 />
 <div className="flex gap-2">
 <Button
 type="submit"
 disabled={loading || !title.trim()}
 size="sm"
 >
 {loading ? "…" : "Add"}
 </Button>
 <Button
 type="button"
 onClick={() => setShowForm(false)}
 variant="ghost"
 size="sm"
 >
 Cancel
 </Button>
 </div>
 </form>
 ) : (
 <Button
 onClick={() => setShowForm(true)}
 variant="link"
 size="sm"
 className="h-auto p-0"
 >
 + Add task
 </Button>
 )}
 </div>
 );
}
