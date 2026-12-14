// The ACP agent starts this credential-free stdio bridge. The MCP server runs
// in the parent Fio process so keys never cross the ACP session boundary.
import { connect } from "node:net";

const socket = connect(process.argv[2]!);
socket.on("error", () => {
  process.exitCode = 1;
});
socket.once("close", () => process.stdin.destroy());
process.stdout.on("error", () => socket.destroy());
process.stdin.on("error", () => socket.destroy());
process.stdin.pipe(socket).pipe(process.stdout);
