export const nodInferenceScript = `const http = require("node:http");
const listPath = "/v1/models";
const chatPath = "/v1/chat/completions";
const maxBody = 8 * 1024 * 1024;

function catalog(chunks) {
  const result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!Array.isArray(result.data) || result.data.length !== 1) throw Error();
  const model = result.data[0];
  const size = model.meta?.n_ctx;
  if (!Number.isSafeInteger(size) || size < 1 || typeof model.id !== "string" || !model.id.trim()) {
    throw Error();
  }
  model.context_length = size;
  return JSON.stringify(result);
}

function shortRequest(bytes) {
  const body = JSON.parse(bytes.toString("utf8"));
  if (!Array.isArray(body?.messages) || body.messages.length !== 2 ||
      !["system","developer"].includes(body.messages[0]?.role) ||
      body.messages[1]?.role !== "user" || body.tools?.length ||
      body.chat_template_kwargs !== undefined ||
      (body.reasoning_effort && !["none", "minimal", "low"].includes(body.reasoning_effort))) {
    return bytes;
  }
  body.chat_template_kwargs = { enable_thinking: false };
  return Buffer.from(JSON.stringify(body));
}

function serve(origin, port, host) {
  const server = http.createServer({
    headersTimeout: 10000,
    requestTimeout: 30000,
    maxHeaderSize: 16384,
  }, (client, reply) => {
    reply.setHeader("connection", "close");
    const list = client.method === "GET" && client.url === listPath;
    const chat = client.method === "POST" && client.url === chatPath;
    if (!list && !chat) return reply.writeHead(404).end();
    const length = client.headers["content-length"];
    if (Number(length) > maxBody) return reply.writeHead(413).end();
    if (list && (Number(length) > 0 || client.headers["transfer-encoding"])) {
      return reply.writeHead(400).end();
    }
    const headers = {};
    if (chat) {
      if (client.headers["content-encoding"] ||
          client.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
        return reply.writeHead(415).end();
      }
      headers["content-type"] = "application/json";
      if (length) headers["content-length"] = length;
    }
    const target = http.request(origin + client.url, {method: client.method, headers, agent: false});
    const stop = status => {
      client.unpipe(target);
      target.destroy();
      if (reply.destroyed || reply.writableEnded) return;
      if (reply.headersSent) reply.destroy();
      else reply.writeHead(status).end();
    };
    const deadline = setTimeout(() => stop(504), list ? 5000 : 1800000);
    reply.on("close", () => {
      clearTimeout(deadline);
      target.destroy();
    });
    client.on("error", () => stop(400));
    reply.on("error", () => stop(502));
    target.on("error", () => stop(502));
    target.on("response", response => {
      response.on("error", () => stop(502));
      if (response.headers["content-encoding"]) return stop(502);
      let received = 0;
      if (chat) {
        reply.writeHead(response.statusCode, {
          "content-type": response.headers["content-type"] || "application/json"
        });
        response.on("data", bytes => {
          received += bytes.length;
          if (received > 64 * 1024 * 1024) stop(502);
        });
        response.pipe(reply);
        return;
      }
      if (response.statusCode !== 200) return stop(502);
      const chunks = [];
      response.on("data", bytes => {
        received += bytes.length;
        if (received > 1024 * 1024) return stop(502);
        chunks.push(bytes);
      });
      response.on("end", () => {
        if (!response.complete || reply.destroyed || reply.writableEnded) return;
        try {
          const body = catalog(chunks);
          reply.writeHead(200, {"content-type": "application/json"}).end(body);
        } catch {
          stop(502);
        }
      });
    });
    if (chat && length && Number(length) <= 16384) {
      const chunks = [];
      client.on("data", chunk => chunks.push(chunk));
      client.on("end", () => {
        if (target.destroyed || !client.complete) return stop(400);
        try {
          const bytes = shortRequest(Buffer.concat(chunks));
          target.setHeader("content-length", bytes.length);
          target.end(bytes);
        } catch {
          stop(400);
        }
      });
      return;
    }
    let sent = 0;
    client.on("data", bytes => {
      sent += bytes.length;
      if (sent > maxBody) stop(413);
    });
    client.pipe(target);
  });
  server.maxConnections = 16;
  return server.listen(port, host);
}
serve("http://inference:18114", 18114, "0.0.0.0");`;

export function nodInferenceService(image: string): string {
	if (
		!/^node:24\.[0-9]+\.[0-9]+-bookworm-slim@sha256:[0-9a-f]{64}$/u.test(image)
	) {
		throw new Error("Nod requires a pinned runtime image for model discovery.");
	}
	return `  model-api:
    image: ${image}
    pull_policy: never
    command:
      - node
      - -e
      - |
        ${nodInferenceScript.replaceAll("\n", "\n        ")}
    init: true
    user: "1000:1000"
    restart: unless-stopped
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    read_only: true
    mem_limit: 128m
    pids_limit: 64
    networks: [local-model]
    depends_on:
      inference:
        condition: service_healthy
    healthcheck:
      test:
        - CMD
        - node
        - -e
        - |
          require("node:http").get("http://127.0.0.1:18114/v1/models", response => {
            response.resume();
            process.exit(response.statusCode === 200 ? 0 : 1);
          }).on("error", () => process.exit(1));
      interval: 15s
      timeout: 6s
      retries: 6
`;
}
