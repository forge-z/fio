import { connect } from "node:net";

const port = Number(process.argv[2]);
const key = process.env.FIO_REACTION_BRIDGE_KEY;
if (
  !Number.isInteger(port) ||
  port <= 0 ||
  port > 65535 ||
  !key ||
  !/^[a-f0-9]{64}$/.test(key)
)
  throw new Error("Missing reaction bridge configuration.");

const socket = connect(port, "127.0.0.1");
socket.on("error", () => {
  process.exitCode = 1;
});
socket.once("close", () => process.stdin.destroy());
process.stdout.on("error", () => socket.destroy());
process.stdin.on("error", () => socket.destroy());
socket.once("connect", () => socket.write(Buffer.from(key, "hex")));
socket.once("data", (ready) => {
  if (ready.toString() !== "1") return socket.destroy();
  process.stdin.pipe(socket).pipe(process.stdout);
});
