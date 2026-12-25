import { EventEmitter } from "node:events";

export class Redis extends EventEmitter {
  ping = async () => "PONG";
  quit = async () => "OK";
  duplicate = () => new Redis();
}
export default Redis;
