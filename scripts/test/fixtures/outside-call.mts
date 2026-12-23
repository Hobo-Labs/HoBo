import { connect } from "node:net";

const socket = connect(9, process.argv[2] ?? "localhost");
socket.on("error", () => undefined);
socket.destroy();
