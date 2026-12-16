import http from "node:http";
import { env } from "node:process";

const socketPath = env.COMPUTER_USE_SOCKET_PATH;
const body = env.COMPUTER_USE_REQUEST;

if (body === undefined) {
  throw new Error("COMPUTER_USE_REQUEST is required");
}

const deadline = Date.now() + 120_000;
const response = await new Promise((resolve, reject) => {
  const request = http.request(
    {
      socketPath,
      method: "POST",
      path: "/call",
      headers: {
        "content-length": Buffer.byteLength(body),
        "content-type": "application/json",
        "x-computer-use-deadline": String(deadline),
      },
    },
    (incoming) => {
      incoming.on("error", reject);
      incoming.setEncoding("utf8");
      let responseBody = "";
      incoming.on("data", (chunk) => {
        responseBody += chunk;
      });
      incoming.on("end", () => {
        resolve({ body: responseBody, statusCode: incoming.statusCode ?? 500 });
      });
    },
  );
  const timer = setTimeout(
    () => request.destroy(new Error("computer-use request deadline exceeded")),
    Math.max(0, deadline - Date.now()),
  );
  request.once("close", () => clearTimeout(timer));
  request.on("error", reject);
  request.end(body);
});

if (response.statusCode !== 200) {
  process.stderr.write(response.body);
  process.exitCode = 1;
} else {
  process.stdout.write(response.body);
}
