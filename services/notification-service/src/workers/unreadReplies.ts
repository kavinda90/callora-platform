/**
 * CAL-216 — once a day, replies to cold email that nobody has read are queued again.
 * Their job gave up after about four hours or vanished with Redis, and each may hold
 * an opt-out.
 */
import { prisma, reportError, stopping } from "@callora/shared";
import { coldReplyQueue } from "../lib/queue.js";
import { within } from "../lib/within.js";

const HOUR_MS = 60 * 60 * 1000;
/** Later than the job's last own try. */
const UNREAD_AFTER_MS = 5 * HOUR_MS;
/** One that still can't be read after so long needs a person. */
const TRY_FOR_MS = 30 * 24 * HOUR_MS;
/** Until the next day's job has shown that it fails too. */
const KEEP_FAILED_S = 2 * 24 * 60 * 60;
const BATCH = 500;
const MAX_REPLIES = 10_000;
const QUEUE_TIMEOUT_MS = 10_000;

class UnreadRepliesError extends Error {
  name = "UnreadRepliesError";
}

export async function queueUnreadReplies(now = new Date()): Promise<void> {
  const day = now.toISOString().slice(0, 10);
  let queued = 0;
  let after: string | undefined;
  while (queued < MAX_REPLIES) {
    const replies: Array<{ id: string }> = await prisma.coldReply.findMany({
      where: {
        handled: false,
        receivedAt: { gte: new Date(now.getTime() - TRY_FOR_MS), lte: new Date(now.getTime() - UNREAD_AFTER_MS) },
        ...(after && { id: { gt: after } }),
      },
      orderBy: { id: "asc" },
      take: BATCH,
      select: { id: true },
    });
    for (const { id } of replies) {
      if (stopping.aborted) return;
      // Another id than the job that gave up, which is kept; the same one all day.
      const jobId = `classify-${id.replace(/:/g, "-")}-${day}`;
      await within(coldReplyQueue.add("classify", { replyId: id }, { jobId, removeOnFail: { age: KEEP_FAILED_S } }), QUEUE_TIMEOUT_MS);
    }
    queued += replies.length;
    if (replies.length < BATCH) break;
    after = replies[replies.length - 1].id;
  }
  if (queued) console.warn(`[cold-reply] ${queued} unread replies queued again`);

  const givenUp = await prisma.coldReply.count({
    where: { handled: false, receivedAt: { lt: new Date(now.getTime() - TRY_FOR_MS) } },
  });
  if (givenUp) {
    reportError("job", "notification-service", new UnreadRepliesError(`${givenUp} replies unread for over 30 days`));
  }
}
