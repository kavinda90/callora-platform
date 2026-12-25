import { EventEmitter } from "node:events";

export class Queue extends EventEmitter {
  add = async () => ({ id: "job" });
  getRepeatableJobs = async () => [];
  removeRepeatableByKey = async () => true;
  close = async () => undefined;
}
export class Worker extends EventEmitter {
  constructor(readonly name: string) {
    super();
  }
  close = async () => undefined;
}
export const QueueEvents = Queue;
export class Job {}
export const DelayedError = Error;
export const UnrecoverableError = Error;
