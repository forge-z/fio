import { connect } from "node:net";

const socket = connect(process.argv[2]!);
socket.on("error", () => {
  process.exitCode = 1;
});
socket.once("close", () => process.stdin.destroy());
process.stdout.on("error", () => socket.destroy());
process.stdin.on("error", () => socket.destroy());
process.stdin.once("end", () => socket.end());
socket.once("connect", () => process.stdin.pipe(socket).pipe(process.stdout));
