// The ACP harness owns stdio. Peer tokens and A2A egress stay in the relay.
import { connect } from "node:net";

const [endpoint, login] = process.argv.slice(2);
if (!/^fio-a2a-[a-f0-9]{40}$/.test(endpoint!) || !/^[a-f0-9]{64}$/.test(login!))
  throw new Error("Missing A2A bridge");
const socket = connect("\0" + endpoint);
socket.on("error", () => {
  process.exitCode = 1;
});
socket.once("close", () => process.stdin.destroy());
process.stdout.on("error", () => socket.destroy());
process.stdin.on("error", () => socket.destroy());
socket.once("connect", () => socket.write(Buffer.from(login!, "hex")));
socket.once("data", (ready) => {
  if (ready.toString() !== "1") return socket.destroy();
  process.stdin.pipe(socket).pipe(process.stdout);
});
